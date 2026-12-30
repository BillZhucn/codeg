use crate::models::{MessageRole, MessageTurn, TurnRole, UnifiedMessage};

/// Group a chronological transcript for parsers where only adjacent tool
/// results belong to the same assistant turn. Keep consecutive assistant
/// messages separate for virtualization. Parsers with native fork IDs or
/// different tool metadata rules must handle those in their own grouping.
pub(super) fn group_into_turns(messages: Vec<UnifiedMessage>) -> Vec<MessageTurn> {
    let mut messages = messages.into_iter().peekable();
    let mut turns = Vec::new();

    while let Some(mut message) = messages.next() {
        let role = match message.role {
            MessageRole::User => TurnRole::User,
            MessageRole::System => TurnRole::System,
            // An orphan tool result starts a turn too. The parser can relocate
            // it later when it has the corresponding call ID.
            MessageRole::Assistant | MessageRole::Tool => TurnRole::Assistant,
        };

        if matches!(role, TurnRole::Assistant) {
            // Each field takes its first known value, except completion time,
            // which comes from the last message that reported one.
            while let Some(tool) = messages.next_if(|m| matches!(m.role, MessageRole::Tool)) {
                message.content.extend(tool.content);
                message.usage = message.usage.or(tool.usage);
                message.duration_ms = message.duration_ms.or(tool.duration_ms);
                message.model = message.model.or(tool.model);
                message.completed_at = tool.completed_at.or(message.completed_at);
            }
        } else {
            message.usage = None;
            message.duration_ms = None;
            message.model = None;
        }

        turns.push(MessageTurn {
            id: format!("turn-{}", turns.len()),
            send_id: None,
            extension_appended: Vec::new(),
            role,
            blocks: message.content,
            timestamp: message.timestamp,
            usage: message.usage,
            duration_ms: message.duration_ms,
            model: message.model,
            completed_at: message.completed_at,
            agent_message_id: message.agent_message_id,
        });
    }
    turns
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ContentBlock, TurnUsage};
    use chrono::DateTime;

    fn message(role: MessageRole, text: &str, seconds: i64) -> UnifiedMessage {
        let timestamp = DateTime::from_timestamp(seconds, 0).unwrap();
        UnifiedMessage {
            id: text.to_owned(),
            role,
            content: vec![ContentBlock::Text {
                text: text.to_owned(),
            }],
            timestamp,
            usage: None,
            duration_ms: None,
            model: None,
            completed_at: Some(timestamp),
            agent_message_id: None,
        }
    }

    #[test]
    fn tool_results_fill_gaps_without_merging_adjacent_assistants() {
        let mut reply = message(MessageRole::Assistant, "reply", 1);
        reply.duration_ms = Some(10);
        let mut first = message(MessageRole::Tool, "first", 2);
        first.usage = Some(TurnUsage {
            input_tokens: 3,
            ..Default::default()
        });
        first.model = Some("first-model".into());
        first.duration_ms = Some(20);
        let mut second = message(MessageRole::Tool, "second", 3);
        second.model = Some("second-model".into());
        second.usage = Some(TurnUsage::default());
        let mut last = message(MessageRole::Tool, "last", 4);
        last.completed_at = None;
        let turns = group_into_turns(vec![
            reply,
            first,
            second,
            last,
            message(MessageRole::Assistant, "next", 5),
            message(MessageRole::Assistant, "separate", 6),
        ]);

        assert_eq!(turns.len(), 3);
        let texts: Vec<_> = turns[0]
            .blocks
            .iter()
            .map(|block| match block {
                ContentBlock::Text { text } => text.as_str(),
                _ => panic!("expected a text block"),
            })
            .collect();
        assert_eq!(texts, ["reply", "first", "second", "last"]);
        assert_eq!(turns[0].timestamp.timestamp(), 1);
        assert_eq!(turns[0].completed_at.unwrap().timestamp(), 3);
        assert_eq!(turns[0].usage.as_ref().unwrap().input_tokens, 3);
        assert_eq!(turns[0].duration_ms, Some(10));
        assert_eq!(turns[0].model.as_deref(), Some("first-model"));
        assert_eq!(turns[1].id, "turn-1");
    }

    #[test]
    fn non_assistant_rows_stay_separate_from_orphan_results() {
        let mut user = message(MessageRole::User, "user", 1);
        user.model = Some("ignored".into());
        let turns = group_into_turns(vec![
            user,
            message(MessageRole::System, "notice", 2),
            message(MessageRole::Tool, "orphan", 3),
        ]);
        assert_eq!(turns.len(), 3);
        assert!(matches!(turns[0].role, TurnRole::User));
        assert!(turns[0].model.is_none());
        assert!(matches!(turns[1].role, TurnRole::System));
        assert!(matches!(turns[2].role, TurnRole::Assistant));
    }
}
