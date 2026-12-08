//! 统一数据模型：消息、事件、会话、设置。
//!
//! 设计原则：内核与界面之间只传这些结构（serde_json），没有 HTTP、没有 SSE——
//! Tauri 的 IPC 就是通道，事件用 `veyra-event` 单通道广播。

use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------- 协议与供应商

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    Anthropic,
    #[default]
    OpenAiChat,
    OpenAiResponses,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderConfig {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub protocol: Protocol,
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    pub model: String,
    #[serde(default = "default_max_tokens")]
    pub max_tokens: u32,
    #[serde(default)]
    pub temperature: Option<f32>,
    /// low / medium / high / off —— 思考预算档位
    #[serde(default)]
    pub reasoning: Option<String>,
    #[serde(default = "default_context_window")]
    pub context_window: u32,
}

fn default_max_tokens() -> u32 {
    8192
}
fn default_context_window() -> u32 {
    200_000
}

impl Default for ProviderConfig {
    fn default() -> Self {
        Self {
            id: "openai".into(),
            name: "OpenAI".into(),
            protocol: Protocol::OpenAiChat,
            base_url: "https://api.openai.com".into(),
            api_key: String::new(),
            model: "gpt-4o".into(),
            max_tokens: default_max_tokens(),
            temperature: None,
            reasoning: None,
            context_window: default_context_window(),
        }
    }
}

// ---------------------------------------------------------------- 消息

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    User,
    Assistant,
    Tool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Block {
    Text {
        text: String,
    },
    Thinking {
        text: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: serde_json::Value,
    },
    ToolResult {
        id: String,
        name: String,
        ok: bool,
        output: String,
        #[serde(default)]
        truncated: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Msg {
    pub id: String,
    pub role: Role,
    pub blocks: Vec<Block>,
    pub at: String,
}

impl Msg {
    pub fn text(role: Role, text: impl Into<String>) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            role,
            blocks: vec![Block::Text { text: text.into() }],
            at: now(),
        }
    }

    pub fn plain_text(&self) -> String {
        let mut out = String::new();
        for b in &self.blocks {
            if let Block::Text { text } = b {
                out.push_str(text);
            }
        }
        out
    }
}

pub fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}

// ---------------------------------------------------------------- 会话

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SessionMode {
    #[default]
    Default,
    Plan,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum ApprovalMode {
    ReadOnly,
    #[default]
    Ask,
    Auto,
    Full,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlanStep {
    pub title: String,
    pub status: String, // pending / in_progress / completed / cancelled
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UsageTotals {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub requests: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    pub title: String,
    pub workspace: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub messages: Vec<Msg>,
    #[serde(default)]
    pub mode: SessionMode,
    #[serde(default)]
    pub approval: ApprovalMode,
    #[serde(default)]
    pub plan: Vec<PlanStep>,
    #[serde(default)]
    pub usage: UsageTotals,
    #[serde(default)]
    pub provider_id: Option<String>,
}

impl Session {
    pub fn new(workspace: String) -> Self {
        let t = now();
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            title: "新会话".into(),
            workspace,
            created_at: t.clone(),
            updated_at: t,
            messages: Vec::new(),
            mode: SessionMode::Default,
            approval: ApprovalMode::Ask,
            plan: Vec::new(),
            usage: UsageTotals::default(),
            provider_id: None,
        }
    }
}

/// 会话列表项（不带上万条消息）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionSummary {
    pub id: String,
    pub title: String,
    pub workspace: String,
    pub updated_at: String,
    pub message_count: usize,
    pub usage: UsageTotals,
}

impl From<&Session> for SessionSummary {
    fn from(s: &Session) -> Self {
        Self {
            id: s.id.clone(),
            title: s.title.clone(),
            workspace: s.workspace.clone(),
            updated_at: s.updated_at.clone(),
            message_count: s.messages.len(),
            usage: s.usage.clone(),
        }
    }
}

// ---------------------------------------------------------------- 设置

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ColorMode {
    Light,
    Dark,
    #[default]
    System,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default)]
    pub providers: Vec<ProviderConfig>,
    #[serde(default)]
    pub active_provider: Option<String>,
    #[serde(default)]
    pub approval: ApprovalMode,
    /// classic / lava / bee / mint / parchment / harmony
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default)]
    pub color_mode: ColorMode,
    /// 界面语言：zh-CN / en
    #[serde(default = "default_lang")]
    pub language: String,
    /// 一回合最多几轮工具往返
    #[serde(default = "default_max_tool_rounds")]
    pub max_tool_rounds: u32,
    #[serde(default)]
    pub system_prompt_extra: String,
    #[serde(default)]
    pub workspace: Option<String>,
    #[serde(default)]
    pub last_session: Option<String>,
}

fn default_theme() -> String {
    "classic".into()
}
fn default_lang() -> String {
    "zh-CN".into()
}
fn default_max_tool_rounds() -> u32 {
    40
}

impl Default for Settings {
    fn default() -> Self {
        let workspace = dirs::home_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|| ".".into());
        Self {
            providers: Vec::new(),
            active_provider: None,
            approval: ApprovalMode::Ask,
            theme: default_theme(),
            color_mode: ColorMode::System,
            language: default_lang(),
            max_tool_rounds: default_max_tool_rounds(),
            system_prompt_extra: String::new(),
            workspace: Some(workspace),
            last_session: None,
        }
    }
}

// ---------------------------------------------------------------- 事件

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    MessageStart {
        session_id: String,
        text: String,
    },
    ThinkingDelta {
        session_id: String,
        delta: String,
    },
    AssistantDelta {
        session_id: String,
        delta: String,
    },
    MessageComplete {
        session_id: String,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        thinking: Option<String>,
        thinking_ms: u64,
    },
    ToolStarted {
        session_id: String,
        call_id: String,
        tool: String,
        input: serde_json::Value,
    },
    ToolOutput {
        session_id: String,
        call_id: String,
        output: String,
        truncated: bool,
    },
    ToolFinished {
        session_id: String,
        call_id: String,
        ok: bool,
    },
    ApprovalRequired {
        session_id: String,
        call_id: String,
        tool: String,
        input: serde_json::Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        diff: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        risk: Option<String>,
    },
    ApprovalResolved {
        session_id: String,
        call_id: String,
        approved: bool,
        by: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        feedback: Option<String>,
    },
    AskUser {
        session_id: String,
        call_id: String,
        questions: Vec<AskQuestion>,
    },
    Usage {
        session_id: String,
        round_id: String,
        #[serde(rename = "final")]
        is_final: bool,
        model: String,
        input_tokens: u64,
        output_tokens: u64,
        cache_read_tokens: u64,
        cache_write_tokens: u64,
    },
    PlanUpdated {
        session_id: String,
        steps: Vec<PlanStep>,
        #[serde(skip_serializing_if = "Option::is_none")]
        explanation: Option<String>,
    },
    FileChanged {
        session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        call_id: Option<String>,
        path: String,
        operation: String,
        added: i64,
        removed: i64,
    },
    TurnComplete {
        session_id: String,
        status: String,
        turn_id: String,
        duration_ms: u64,
        files: Vec<TurnFileStat>,
    },
    SessionTitle {
        session_id: String,
        title: String,
    },
    Notice {
        #[serde(skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        message: String,
    },
    Error {
        session_id: String,
        message: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnFileStat {
    pub path: String,
    pub added: i64,
    pub removed: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AskQuestion {
    pub question: String,
    #[serde(default)]
    pub header: Option<String>,
    #[serde(default)]
    pub options: Vec<AskOption>,
    #[serde(default)]
    pub multi_select: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AskOption {
    pub label: String,
    #[serde(default)]
    pub description: Option<String>,
}

// ---------------------------------------------------------------- 工具契约

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolSchema {
    pub name: String,
    pub description: String,
    pub parameters: serde_json::Value,
}

#[derive(Debug, Clone, Default)]
pub struct ToolOutcome {
    pub ok: bool,
    pub output: String,
    pub truncated: bool,
    /// 相对工作区的文件改动（供回合末汇总）
    pub changes: Vec<FileChange>,
}

#[derive(Debug, Clone)]
pub struct FileChange {
    pub path: String,
    pub operation: String,
    pub added: i64,
    pub removed: i64,
}

// ---------------------------------------------------------------- Token 用量

#[derive(Debug, Clone, Default)]
pub struct Usage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
}
