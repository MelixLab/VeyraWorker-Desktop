//! 全局状态 + 落盘。
//!
//! 会话与设置在内存里共享（Mutex），改动后立刻原子写盘；
//! 审批与提问用 oneshot channel 挂起，等前端 resolve。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use anyhow::anyhow;
use tokio::sync::oneshot;

use crate::config;
use crate::session;
use crate::tools::shell::Jobs;
use crate::types::{Session, Settings};

#[derive(Debug, Clone)]
pub struct ApprovalDecision {
    pub approved: bool,
    pub feedback: Option<String>,
    pub always: bool,
}

pub struct AppState {
    pub settings: Mutex<Settings>,
    pub sessions: Mutex<HashMap<String, Session>>,
    pub approvals: Mutex<HashMap<String, oneshot::Sender<ApprovalDecision>>>,
    pub asks: Mutex<HashMap<String, oneshot::Sender<Vec<String>>>>,
    pub running: Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
    pub jobs: Jobs,
}

impl AppState {
    pub fn new() -> Arc<Self> {
        let settings = config::load_settings().unwrap_or_default();
        let mut sessions = HashMap::new();
        for summary in session::list() {
            if let Ok(s) = session::load(&summary.id) {
                sessions.insert(s.id.clone(), s);
            }
        }
        Arc::new(Self {
            settings: Mutex::new(settings),
            sessions: Mutex::new(sessions),
            approvals: Mutex::new(HashMap::new()),
            asks: Mutex::new(HashMap::new()),
            running: Mutex::new(HashMap::new()),
            jobs: Jobs::default(),
        })
    }

    pub fn session(&self, id: &str) -> Option<Session> {
        self.sessions.lock().unwrap().get(id).cloned()
    }

    pub fn put_session(&self, session: Session) {
        self.sessions
            .lock()
            .unwrap()
            .insert(session.id.clone(), session);
    }

    pub fn mutate_session<F: FnOnce(&mut Session)>(&self, id: &str, f: F) {
        if let Some(s) = self.sessions.lock().unwrap().get_mut(id) {
            f(s);
        }
    }

    pub fn create_session(&self, workspace: String) -> Session {
        let s = Session::new(workspace);
        self.put_session(s.clone());
        let _ = session::save(&s);
        s
    }

    pub fn delete_session(&self, id: &str) -> anyhow::Result<()> {
        self.sessions.lock().unwrap().remove(id);
        session::delete(id)
    }

    pub fn resolve_approval(&self, call_id: &str, decision: ApprovalDecision) -> anyhow::Result<()> {
        let tx = self
            .approvals
            .lock()
            .unwrap()
            .remove(call_id)
            .ok_or_else(|| anyhow!("没有待审批的调用：{call_id}"))?;
        tx.send(decision).map_err(|_| anyhow!("审批通道已关闭"))?;
        Ok(())
    }

    pub fn resolve_ask(&self, call_id: &str, answers: Vec<String>) -> anyhow::Result<()> {
        let tx = self
            .asks
            .lock()
            .unwrap()
            .remove(call_id)
            .ok_or_else(|| anyhow!("没有等待回答的提问：{call_id}"))?;
        tx.send(answers).map_err(|_| anyhow!("提问通道已关闭"))?;
        Ok(())
    }

    pub fn abort(&self, session_id: &str) -> bool {
        match self.running.lock().unwrap().get(session_id) {
            Some(flag) => {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
                true
            }
            None => false,
        }
    }

    pub fn save_settings(&self, next: Settings) -> anyhow::Result<()> {
        config::save_settings(&next)?;
        *self.settings.lock().unwrap() = next;
        Ok(())
    }

    pub fn data_dir(&self) -> PathBuf {
        config::data_dir()
    }
}

pub fn persist(state: &Arc<AppState>, session_id: &str) {
    if let Some(s) = state.session(session_id) {
        let _ = session::save(&s);
    }
}
