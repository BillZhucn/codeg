//! Minimal, content-free inputs to the existing accounting projector.
//! Preserve presence, identifiers, clocks, deduplication and launch order.
//! A step we cannot represent disables replay for its block, not accounting.
use super::*;
use super::usage_snapshot::{valid_id, valid_model};

fn mark(present: bool) -> String {
    if present { ".".into() } else { String::new() }
}

fn token(id: &str) -> Option<String> {
    (id.is_empty() || valid_id(id)).then(|| id.to_owned())
}

fn call_id(call: &ChatToolCall) -> Option<ChatToolCall> {
    Some(ChatToolCall { id: token(&call.id)?, ..Default::default() })
}

fn worker(id: &str) -> Option<LaunchedSubagent> {
    Some(LaunchedSubagent { conversation_id: token(id)?, ..Default::default() })
}

pub(super) fn reduce(step: &Step) -> Option<Step> {
    let mut out = Step { status: step.status, ..Default::default() };
    if let Some(m) = &step.metadata {
        let model = m.model_info.as_ref().and_then(display_model_name);
        if !valid_model(model.as_deref()) {
            return None;
        }
        let mut usage = m.model_usage.clone();
        if let Some(u) = usage.as_mut() {
            token(&u.response_id)?;
            // message_id is a fallback for a discarded response's model.
            u.message_id = if step.is_discarded_planner_attempt() {
                token(&u.message_id)?
            } else {
                String::new()
            };
        }
        out.metadata = Some(StepMetadata {
            created_at: m.created_at.clone(),
            completed_at: m.completed_at.clone(),
            model_usage: usage,
            generator_model: m.generator_model,
            execution_id: token(&m.execution_id)?,
            model_info: model.map(|model_name| ModelInfo { model_name, ..Default::default() }),
            ..Default::default()
        });
    }
    if let Some(user) = &step.user_input {
        let text = user_input_text(user);
        if let Some(text) = &text {
            if !visible_usage_prompt(&truncate_str(text, TEXT_CAP)) {
                return None;
            }
        }
        let inline = user.media.iter().any(|media| {
            media.mime_type.starts_with("image/") && !media.data.is_empty()
        });
        if text.is_none() && !inline && !user.media.is_empty() {
            // A file-backed image may become visible outside SQLite.
            return None;
        }
        // Inline images already establish the duration boundary. Record
        // only a visible prompt marker, never image bytes or a file name.
        out.user_input = Some(UserInput { query: mark(text.is_some() || inline), ..Default::default() });
    }
    if let Some(msg) = step.delivered_message() {
        let mut notification = SystemMessage {
            kind: step.system_message.as_ref()?.kind.clone(),
            ..Default::default()
        };
        let mut message = TaskMessage { id: token(&msg.id)?, priority: msg.priority, ..Default::default() };
        if let Some((sender, text)) = step.agent_message() {
            if !visible_usage_prompt(&truncate_str(text, TEXT_CAP)) {
                return None;
            }
            message.sender = token(sender)?;
            notification.display = Some(SystemMessageDisplay {
                sections: vec![SystemMessageBody { text: ".".into(), ..Default::default() }],
            });
        }
        notification.message = Some(message);
        out.system_message = Some(notification);
    }
    if let Some(err) = &step.error_message {
        out.error_message = Some(ErrorMessageStep {
            effect: err.effect,
            should_show_user: err.should_show_user,
            error: step.turn_failure().map(|_| ErrorDetails {
                user_error_message: ".".into(),
                ..Default::default()
            }),
        });
    }
    if let Some(planner) = &step.planner_response {
        out.planner_response = Some(PlannerResponse {
            thinking: mark(!planner.thinking.trim().is_empty()),
            response: mark(!planner.response.trim().is_empty()),
            tool_calls: planner.tool_calls.iter().map(call_id).collect::<Option<_>>()?,
            ..Default::default()
        });
    }
    out.checkpoint = step.checkpoint.clone();
    let mut render = GenericRender::default();
    if let Some(original) = correlating_call(step) {
        let mut call = call_id(original)?;
        if original.name == INVOKE_SUBAGENT_TOOL_NAME {
            call.name = INVOKE_SUBAGENT_TOOL_NAME.into();
            if let Some(child) = step.launched_subagent() {
                render.subject = Some(GenericRenderSubject {
                    subagent: Some(worker(&child.conversation_id)?),
                });
            }
        } else if original.name == SWARM_TOOL_NAME {
            let mut ids = Vec::new();
            step_launched_children(step, &mut ids);
            if !ids.is_empty() {
                call.name = SWARM_TOOL_NAME.into();
                call.arguments_json = r#"{"action":"add"}"#.into();
                render.details.push(GenericRenderDetails {
                    subagents: ids.iter().map(|id| worker(id)).collect::<Option<_>>()?,
                    ..Default::default()
                });
            }
        }
        out.metadata.as_mut()?.tool_call = Some(call);
    }
    let outcome = step_outcome(step).is_some();
    if outcome || render.subject.is_some() || !render.details.is_empty() {
        out.generic_tool = Some(GenericTool {
            result: Some(GenericResult { text: mark(outcome), render: Some(render) }),
        });
    }
    Some(out)
}
