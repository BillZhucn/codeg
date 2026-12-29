//! Opt-in representation of nested subagent history. Indices are local to
//! this response, after window selection, approval and live-turn matching.
//! Only the owned response is changed. There is no server-side lookup token,
//! cache entry, or second read when the user expands a step.

use serde::{ser::SerializeSeq, Serialize, Serializer};

use crate::models::{
    AgentTimelineEntry, AgentToolCall, ContentBlock, ConversationTurnsPage, DbConversationDetail,
    MessageTurn, TurnRole,
};

const MIN_ENTRIES: usize = 32;

#[derive(Serialize)]
pub struct WindowResponse<T> {
    #[serde(flatten)]
    body: T,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    compact_tools_v1: Vec<CompactBlock>,
}

impl WindowResponse<DbConversationDetail> {
    pub(crate) fn detail(mut body: DbConversationDetail, enabled: Option<bool>) -> Self {
        // A full read (including export) always gets the original shape.
        let compact_tools_v1 = if enabled == Some(true) && body.turns_offset.is_some() {
            take_tools(&mut body.turns)
        } else {
            Vec::new()
        };
        Self {
            body,
            compact_tools_v1,
        }
    }
}

impl WindowResponse<ConversationTurnsPage> {
    pub(crate) fn page(mut body: ConversationTurnsPage, enabled: Option<bool>) -> Self {
        let compact_tools_v1 = if enabled == Some(true) {
            take_tools(&mut body.turns)
        } else {
            Vec::new()
        };
        Self {
            body,
            compact_tools_v1,
        }
    }
}

// [turn index, block index, flat calls, flat timeline]. Keep the two
// vectors together so a timeline marker always indexes its own calls.
type CompactBlock = (usize, usize, FlatCalls, FlatTimeline);

fn take_tools(turns: &mut [MessageTurn]) -> Vec<CompactBlock> {
    let mut packed = Vec::new();
    for (i, turn) in turns.iter_mut().enumerate() {
        if !matches!(turn.role, TurnRole::Assistant) {
            continue;
        }
        for (j, block) in turn.blocks.iter_mut().enumerate() {
            let ContentBlock::ToolResult {
                agent_stats: Some(stats),
                ..
            } = block else {
                continue;
            };
            let calls = stats.tool_calls.len();
            // Preserve unfamiliar or inconsistent records verbatim. Do not
            // misclassify them as empty messages or lose a step on decode.
            if calls + stats.timeline.len() < MIN_ENTRIES {
                continue;
            }
            if !stats.timeline.iter().all(|entry| match entry.entry_type.as_str() {
                "text" | "thinking" => entry.text.is_some() && entry.child_index.is_none(),
                "tool_call" => {
                    entry.text.is_none()
                        && entry.child_index.is_some_and(|n| n < calls && (n as u64) < (1_u64 << 53))
                }
                _ => false,
            }) {
                continue;
            }
            packed.push((
                i,
                j,
                FlatCalls(std::mem::take(&mut stats.tool_calls)),
                FlatTimeline(std::mem::take(&mut stats.timeline)),
            ));
        }
    }
    packed
}

struct FlatCalls(Vec<AgentToolCall>);
struct FlatTimeline(Vec<AgentTimelineEntry>);

// Destructure every field explicitly. A change to either record must also
// consider this wire format. Missing optional values occupy one null slot.
impl Serialize for FlatCalls {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(self.0.len() * 4))?;
        for AgentToolCall {
            tool_name,
            input_preview,
            output_preview,
            is_error,
        } in &self.0 {
            seq.serialize_element(tool_name)?;
            seq.serialize_element(input_preview)?;
            seq.serialize_element(output_preview)?;
            seq.serialize_element(is_error)?;
        }
        seq.end()
    }
}

impl Serialize for FlatTimeline {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(self.0.len() * 3))?;
        for AgentTimelineEntry {
            entry_type,
            text,
            child_index,
        } in &self.0 {
            seq.serialize_element(entry_type)?;
            seq.serialize_element(text)?;
            seq.serialize_element(child_index)?;
        }
        seq.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{AgentExecutionStats, AgentType};
    use serde_json::{json, Value};

    fn page(agent: AgentType) -> ConversationTurnsPage {
        let mut stats = AgentExecutionStats {
            agent_type: Some(agent.as_wire().into_owned()),
            status: Some("completed".into()),
            total_tokens: Some(12345),
            total_tool_use_count: Some(500),
            recovered_result: Some("report".into()),
            ..Default::default()
        };
        for i in 0_usize..500 {
            stats.tool_calls.push(AgentToolCall {
                tool_name: "read".into(),
                input_preview: (i != 0).then(|| format!("file-{i}")),
                output_preview: (i != 1).then(|| format!("output {i}")),
                is_error: i == 1,
            });
            stats.timeline.push(AgentTimelineEntry {
                entry_type: "tool_call".into(),
                child_index: Some(i),
                text: None,
            });
            stats.timeline.push(AgentTimelineEntry {
                entry_type: if i.is_multiple_of(2) { "text" } else { "thinking" }.into(),
                text: Some(format!("step {i}")),
                child_index: None,
            });
        }
        let turn = serde_json::from_value(json!({
            "id": "t", "role": "assistant", "timestamp": "2026-12-29T00:00:00Z",
            "blocks": [
                {"type":"text", "text":"progress"},
                {
                    "type":"tool_result", "tool_use_id":"call", "output_preview":"failure",
                    "is_error":true, "agent_stats":stats, "exit_code":1,
                    "images":[{"data":"AAAA","mime_type":"image/png"}]
                },
                {"type":"text", "text":"final"}
            ]
        })).unwrap();
        ConversationTurnsPage {
            turns: vec![turn],
            turns_offset: 90,
            turns_total: 91,
            assistant_turns_before_offset: 45,
            user_turns_before_offset: 45,
            prefix_hash: "0102030405060708".into(),
            prefix_hash_before_index: "1112131415161718".into(),
            uncovered_prefix_max_ts: None,
        }
    }

    #[test]
    fn compact_page_round_trips_and_saves_42954_bytes_for_500_calls() {
        for agent in [AgentType::Codex, AgentType::ClaudeCode, AgentType::Antigravity] {
            let source = page(agent);
            let legacy = serde_json::to_vec(&source).unwrap();
            for enabled in [None, Some(false)] {
                assert_eq!(
                    serde_json::to_vec(&WindowResponse::page(source.clone(), enabled)).unwrap(),
                    legacy
                );
            }
            let bytes = serde_json::to_vec(&WindowResponse::page(source.clone(), Some(true))).unwrap();
            assert_eq!(legacy.len(), bytes.len() + 42_954);
            let mut decoded: Value = serde_json::from_slice(&bytes).unwrap();
            let packed = decoded.as_object_mut().unwrap().remove("compact_tools_v1").unwrap();
            let row = &packed[0];
            assert_eq!(row[0], 0);
            assert_eq!(row[1], 1);
            let stats = &mut decoded["turns"][0]["blocks"][1]["agent_stats"];
            let calls = row[2].as_array().unwrap();
            let timeline = row[3].as_array().unwrap();
            assert_eq!(calls.len(), 500 * 4);
            assert_eq!(timeline.len(), 1000 * 3);
            let mut decoded_calls = Vec::new();
            for [name, input, output, failed] in calls.as_chunks::<4>().0 {
                let mut call = json!({"tool_name":name,"is_error":failed});
                if !input.is_null() {
                    call["input_preview"] = input.clone();
                }
                if !output.is_null() {
                    call["output_preview"] = output.clone();
                }
                decoded_calls.push(call);
            }
            stats["tool_calls"] = Value::Array(decoded_calls);
            let mut entries = Vec::new();
            for [kind, text, child] in timeline.as_chunks::<3>().0 {
                let entry = if kind == "tool_call" {
                    assert!(text.is_null());
                    json!({"type":kind,"childIndex":child})
                } else {
                    assert!(child.is_null());
                    json!({"type":kind,"text":text})
                };
                entries.push(entry);
            }
            stats["timeline"] = Value::Array(entries);
            assert_eq!(decoded, serde_json::to_value(source).unwrap());
        }
    }

    #[test]
    fn malformed_or_small_transcripts_stay_inline() {
        let mut source = page(AgentType::Codex);
        for (kind, text, child, calls) in [
            ("unknown", Some("new"), None, 500),
            ("text", None, None, 500),
            ("thinking", Some("text"), Some(0), 500),
            ("tool_call", None, None, 500),
            ("tool_call", Some("text"), Some(0), 500),
            ("tool_call", None, Some(500), 500),
            ("tool_call", None, Some(usize::MAX), 500),
            ("text", Some("small"), None, 30),
        ] {
            let ContentBlock::ToolResult { agent_stats: Some(stats), .. } =
                &mut source.turns[0].blocks[1]
            else {
                unreachable!();
            };
            stats.tool_calls.truncate(calls);
            stats.timeline = vec![AgentTimelineEntry {
                entry_type: kind.into(),
                text: text.map(String::from),
                child_index: child,
            }];
            assert_eq!(
                serde_json::to_vec(&WindowResponse::page(source.clone(), Some(true))).unwrap(),
                serde_json::to_vec(&source).unwrap()
            );
        }
    }
}
