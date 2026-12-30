//! Backing implementation for the read-only `get_agent_options` MCP tool.
//!
//! Reads available `model`, `effort`, `mode`, and extra config options in
//! priority order:
//!   1. Pure in-memory TTL cache (zero SQLite / disk writes)
//!   2. Already-ready live ACP session matching `agent_type` (and `model` if given)
//!   3. Fallback transient probe via `acp_describe_agent_options_core`

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use codeg_protocol::agent::AgentInstanceId;
use async_trait::async_trait;
use tokio::sync::Mutex;

use crate::acp::agent_options_tool::{AgentOptionsAccess, AgentOptionsOutcome};
use crate::acp::delegation::broker::DelegationBroker;
use crate::acp::error::AcpError;
use crate::acp::manager::ConnectionManager;
use crate::acp::session_messaging::SessionMessagingRuntimeConfig;
use crate::acp::session_options::{
    current_option_value, find_model_option, project_agent_options_outcome, resolve_option_value,
    AgentOptionsSource,
};
use crate::acp::types::AgentOptionsSnapshot;
use crate::db::service::agent_setting_service;
use crate::db::AppDatabase;
use crate::models::AgentType;

const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_CACHE_ENTRIES: usize = 64;

#[derive(Clone)]
struct CachedAgentOptions {
    snapshot: AgentOptionsSnapshot,
    cached_at: Instant,
}

#[derive(Default)]
struct OptionsCache {
    entries: HashMap<(AgentInstanceId, Option<String>), CachedAgentOptions>,
}

impl OptionsCache {
    fn prune_expired(&mut self, now: Instant, ttl: Duration) {
        self.entries
            .retain(|_, entry| now.duration_since(entry.cached_at) < ttl);
    }

    fn get(
        &mut self,
        key: &(AgentInstanceId, Option<String>),
        now: Instant,
        ttl: Duration,
    ) -> Option<AgentOptionsSnapshot> {
        self.prune_expired(now, ttl);
        self.entries.get(key).map(|entry| entry.snapshot.clone())
    }

    fn insert(
        &mut self,
        key: (AgentInstanceId, Option<String>),
        snapshot: AgentOptionsSnapshot,
        now: Instant,
        ttl: Duration,
        max_entries: usize,
    ) {
        self.prune_expired(now, ttl);
        if self.entries.len() >= max_entries && !self.entries.contains_key(&key) {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.cached_at)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest_key);
            }
        }
        self.entries.insert(
            key,
            CachedAgentOptions {
                snapshot,
                cached_at: now,
            },
        );
    }
}

pub struct LiveAgentOptionsAccess {
    db: Arc<AppDatabase>,
    manager: Arc<ConnectionManager>,
    broker: Arc<DelegationBroker>,
    session_messaging_config: SessionMessagingRuntimeConfig,
    data_dir: Arc<PathBuf>,
    cache: Mutex<OptionsCache>,
}

impl LiveAgentOptionsAccess {
    pub fn new(
        db: Arc<AppDatabase>,
        manager: Arc<ConnectionManager>,
        broker: Arc<DelegationBroker>,
        session_messaging_config: SessionMessagingRuntimeConfig,
        data_dir: PathBuf,
    ) -> Self {
        Self {
            db,
            manager,
            broker,
            session_messaging_config,
            data_dir: Arc::new(data_dir),
            cache: Mutex::new(OptionsCache::default()),
        }
    }

    async fn is_agent_disabled(&self, agent_type: AgentType) -> bool {
        let Ok(rows) = agent_setting_service::list(&self.db.conn).await else {
            return false;
        };
        rows.into_iter().any(|row| {
            !row.enabled
                && serde_json::from_str::<AgentType>(&row.agent_type).ok() == Some(agent_type)
        })
    }
}

#[async_trait]
impl AgentOptionsAccess for LiveAgentOptionsAccess {
    async fn get_agent_options(
        &self,
        agent_type: AgentType,
        model: Option<String>,
        refresh: bool,
    ) -> AgentOptionsOutcome {
        let delegation_cfg = self.broker.config_snapshot().await;
        let messaging_enabled = self.session_messaging_config.is_enabled().await;
        if !delegation_cfg.enabled && !messaging_enabled {
            return AgentOptionsOutcome::refused(
                agent_type.as_wire(),
                "disabled",
                "Delegation and session messaging are both disabled in settings.",
            );
        }
        if self.is_agent_disabled(agent_type).await {
            return AgentOptionsOutcome::refused(
                agent_type.as_wire(),
                "agent_disabled",
                format!("Agent '{}' is disabled in settings.", agent_type.as_wire()),
            );
        }

        let defaults = delegation_cfg.agent_defaults.get(&agent_type);
        let fixed = defaults.and_then(|entry| entry.agent_instance.clone());
        let defaults = defaults.map(|entry| entry.options.clone());
        let model_key = model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        // A different account can expose different models. Resolve the same
        // background source as delegation before consulting any cached result.
        let instance = match crate::commands::acp::probed_instance(
            &self.db, self.data_dir.as_path(), agent_type, fixed, None, false,
        ).await {
            Ok(instance) => instance,
            Err(e) => return AgentOptionsOutcome::refused(
                agent_type.as_wire(), "probe_failed", e.to_string(),
            ),
        };
        let cache_key = (instance.clone(), model_key.clone());

        if !refresh {
            let now = Instant::now();
            if let Some(snapshot) = self.cache.lock().await.get(&cache_key, now, CACHE_TTL) {
                return project_agent_options_outcome(
                    agent_type,
                    &snapshot,
                    defaults,
                    AgentOptionsSource::Cache,
                    true,
                    None,
                );
            }
            if let Some(snapshot) = self
                .manager
                .live_options_snapshot(&instance, model_key.as_deref())
                .await
            {
                let note = Some(
                    "Read from an active session (use refresh=true to probe fresh defaults)."
                        .to_string(),
                );
                return project_agent_options_outcome(
                    agent_type,
                    &snapshot,
                    defaults,
                    AgentOptionsSource::LiveSession,
                    false,
                    note,
                );
            }
        }

        let mut preferred = BTreeMap::new();
        let requested_pair: Option<(String, String)> = if let Some(raw_model) = model_key.as_deref()
        {
            let mut resolved_pair = if !refresh {
                let cached_base = {
                    let mut cache = self.cache.lock().await;
                    cache.get(&(instance.clone(), None), Instant::now(), CACHE_TTL)
                };
                cached_base.and_then(|base| {
                    find_model_option(&base.config_options).and_then(|opt| {
                        resolve_option_value(opt, raw_model)
                            .ok()
                            .map(|wire_id| (opt.id.clone(), wire_id))
                    })
                })
            } else {
                None
            };
            if resolved_pair.is_none() && !refresh {
                if let Some(live) = self.manager.live_options_snapshot(&instance, None).await {
                    resolved_pair = find_model_option(&live.config_options).and_then(|opt| {
                        resolve_option_value(opt, raw_model)
                            .ok()
                            .map(|wire_id| (opt.id.clone(), wire_id))
                    });
                }
            }
            let (req_id, req_val) =
                resolved_pair.unwrap_or_else(|| ("model".to_string(), raw_model.to_string()));
            preferred.insert(req_id.clone(), req_val.clone());
            Some((req_id, req_val))
        } else {
            None
        };

        let probe_error = |err: AcpError| {
            let code = match &err {
                AcpError::ProbeTimedOut => "probe_timed_out",
                AcpError::SdkNotInstalled(_) => "agent_not_installed",
                _ => "probe_failed",
            };
            AgentOptionsOutcome::refused(agent_type.as_wire(), code, err.to_string())
        };

        let mut snapshot = match crate::commands::acp::acp_describe_agent_options_core(
            &self.manager,
            &self.db,
            self.data_dir.as_path(),
            agent_type,
            Some(instance.clone()),
            false,
            None,
            preferred,
        )
        .await
        {
            Ok(s) => s,
            Err(err) => return probe_error(err),
        };

        let mut unapplied_model = requested_pair.as_ref().is_some_and(|(req_id, _)| {
            snapshot
                .unapplied_config_ids
                .iter()
                .any(|id| id == req_id)
        });

        // On a cold cache, callers may pass a display name (e.g. "GPT-5 Mini"),
        // differently cased id, or hit an agent whose model selector id is not
        // literally "model". Resolve against the freshly discovered model
        // selector and re-probe once with `(opt.id, wire_id)` when needed.
        if unapplied_model {
            if let Some(raw_model) = model_key.as_deref() {
                if let Some((opt_id, wire_id, active_id)) =
                    find_model_option(&snapshot.config_options).and_then(|opt| {
                        resolve_option_value(opt, raw_model)
                            .ok()
                            .map(|id| (opt.id.clone(), id, current_option_value(opt)))
                    })
                {
                    if active_id == wire_id {
                        unapplied_model = false;
                    } else if requested_pair
                        .as_ref()
                        .map(|(k, v)| (k.as_str(), v.as_str()))
                        != Some((opt_id.as_str(), wire_id.as_str()))
                    {
                        let mut retry_preferred = BTreeMap::new();
                        retry_preferred.insert(opt_id.clone(), wire_id);
                        snapshot = match crate::commands::acp::acp_describe_agent_options_core(
                            &self.manager,
                            &self.db,
                            self.data_dir.as_path(),
                            agent_type,
                            Some(instance.clone()),
                            false,
                            None,
                            retry_preferred,
                        )
                        .await
                        {
                            Ok(s) => s,
                            Err(err) => return probe_error(err),
                        };
                        unapplied_model = snapshot
                            .unapplied_config_ids
                            .iter()
                            .any(|id| id == &opt_id);
                    }
                }
            }
        }

        let note = if unapplied_model {
            Some(format!(
                "Requested model {:?} was not applied by {}; showing options for its active model instead.",
                model_key.as_deref().unwrap_or(""),
                agent_type.as_wire()
            ))
        } else {
            None
        };

        // Do not cache an unapplied model probe under the requested model key.
        if !unapplied_model {
            self.cache.lock().await.insert(
                cache_key,
                snapshot.clone(),
                Instant::now(),
                CACHE_TTL,
                MAX_CACHE_ENTRIES,
            );
        }

        project_agent_options_outcome(
            agent_type,
            &snapshot,
            defaults,
            AgentOptionsSource::Probe,
            false,
            note,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::delegation::broker::ConversationDepthLookup;
    use crate::acp::delegation::spawner::{mock::MockSpawner, ConnectionSpawner};
    use crate::acp::delegation::types::DelegationError;

    struct RootDepth;

    #[async_trait]
    impl ConversationDepthLookup for RootDepth {
        async fn parent_of(&self, _id: i32) -> Result<Option<i32>, DelegationError> {
            Ok(None)
        }
    }

    #[test]
    fn options_cache_hits_expires_and_evicts_oldest() {
        let mut cache = OptionsCache::default();
        let t0 = Instant::now();
        let snap = AgentOptionsSnapshot::default();
        let k1 = (AgentInstanceId::default_for(AgentType::Codex), None);
        let k2 = (AgentInstanceId::default_for(AgentType::ClaudeCode), None);
        let k3 = (AgentInstanceId::default_for(AgentType::Gemini), None);

        cache.insert(k1.clone(), snap.clone(), t0, Duration::from_secs(10), 2);
        cache.insert(
            k2.clone(),
            snap.clone(),
            t0 + Duration::from_secs(1),
            Duration::from_secs(10),
            2,
        );
        assert!(cache.get(&k1, t0 + Duration::from_secs(2), Duration::from_secs(10)).is_some());

        let work = ("codex@work".parse::<AgentInstanceId>().unwrap(), None);
        assert!(cache.get(&work, t0 + Duration::from_secs(2), Duration::from_secs(10)).is_none());

        // Inserting a 3rd entry evicts the oldest (k1).
        cache.insert(
            k3.clone(),
            snap,
            t0 + Duration::from_secs(2),
            Duration::from_secs(10),
            2,
        );
        assert!(cache.get(&k1, t0 + Duration::from_secs(3), Duration::from_secs(10)).is_none());
        assert!(cache.get(&k2, t0 + Duration::from_secs(3), Duration::from_secs(10)).is_some());
        assert!(cache.get(&k3, t0 + Duration::from_secs(3), Duration::from_secs(10)).is_some());

        // Past TTL all entries expire cleanly.
        assert!(cache.get(&k3, t0 + Duration::from_secs(20), Duration::from_secs(10)).is_none());
    }

    #[tokio::test]
    async fn disabled_when_both_delegation_and_session_messaging_are_off() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(RootDepth) as Arc<dyn ConversationDepthLookup>,
        ));
        let access = LiveAgentOptionsAccess::new(
            Arc::new(AppDatabase {
                conn: db.conn.clone(),
            }),
            Arc::new(ConnectionManager::new()),
            broker,
            SessionMessagingRuntimeConfig::new(),
            PathBuf::from("/tmp"),
        );

        let outcome = access.get_agent_options(AgentType::Codex, None, false).await;
        assert!(!outcome.ok);
        assert_eq!(outcome.error_code.as_deref(), Some("disabled"));
    }
}
