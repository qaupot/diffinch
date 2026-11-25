use crate::git::{Cancellation, Result, SigningPrompt};
use std::{
    collections::HashMap,
    sync::{mpsc, Arc, Mutex},
};

#[derive(Default)]
pub struct Sessions(pub Mutex<HashMap<String, Arc<Session>>>);

#[derive(Default)]
pub struct Session(Mutex<Pending>);

#[derive(Default)]
struct Pending {
    id: u32,
    reply: Option<Option<String>>,
    wake: Option<Arc<mpsc::Sender<()>>>,
}

impl Session {
    pub fn ask(
        &self,
        retry: bool,
        stopped: &Cancellation,
        emit: impl FnOnce(SigningPrompt) -> Result<()>,
    ) -> Result<Option<String>> {
        let (sender, receiver) = mpsc::channel();
        let sender = Arc::new(sender);
        stopped.wake_on_cancel(&sender);
        {
            let mut pending = self.0.lock().map_err(|_| "workerLocked")?;
            pending.id += 1;
            pending.reply = None;
            pending.wake = Some(sender);
            let prompt = SigningPrompt {
                prompt_id: pending.id,
                retry,
            };
            drop(pending);
            if let Err(error) = emit(prompt) {
                self.0.lock().map_err(|_| "workerLocked")?.wake = None;
                return Err(error);
            }
        }
        loop {
            let mut pending = self.0.lock().map_err(|_| "workerLocked")?;
            if stopped.is_cancelled() {
                pending.wake = None;
                pending.reply = None;
                return Err("transferCancelled".into());
            }
            if let Some(reply) = pending.reply.take() {
                pending.wake = None;
                return Ok(reply);
            }
            drop(pending);
            receiver.recv().map_err(|_| "signingPromptUnavailable")?;
        }
    }

    pub fn answer(&self, id: u32, passphrase: Option<String>) -> Result<()> {
        if passphrase
            .as_ref()
            .is_some_and(|value| value.len() > 4096 || value.contains(['\n', '\r', '\0']))
        {
            return Err("invalidSigningPassphrase".into());
        }
        let mut pending = self.0.lock().map_err(|_| "workerLocked")?;
        if pending.id != id || pending.reply.is_some() {
            return Err("staleSigningPrompt".into());
        }
        let wake = pending.wake.clone().ok_or("staleSigningPrompt")?;
        pending.reply = Some(passphrase);
        wake.send(()).map_err(|_| "staleSigningPrompt".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scopes_replies_to_the_current_request_and_rejects_duplicates() {
        let session = Session::default();
        let stopped = Cancellation::default();
        for retry in [false, true] {
            let answer = session
                .ask(retry, &stopped, |prompt| {
                    assert_eq!(prompt.retry, retry);
                    assert!(session
                        .answer(prompt.prompt_id + 1, Some("wrong request".into()))
                        .is_err());
                    assert!(session
                        .answer(prompt.prompt_id, Some("invalid\nsecret".into()))
                        .is_err());
                    session
                        .answer(prompt.prompt_id, Some("valid".into()))
                        .unwrap();
                    assert!(session
                        .answer(prompt.prompt_id, Some("duplicate".into()))
                        .is_err());
                    Ok(())
                })
                .unwrap();
            assert_eq!(answer.as_deref(), Some("valid"));
        }
        assert!(session.answer(2, Some("expired".into())).is_err());
    }

    #[test]
    fn cancellation_drops_pending_secrets_and_wakes_the_waiter() {
        let session = Session::default();
        let stopped = Cancellation::default();
        assert!(session
            .ask(false, &stopped, |prompt| {
                session
                    .answer(prompt.prompt_id, Some("discard me".into()))
                    .unwrap();
                stopped.cancel();
                Ok(())
            })
            .is_err());
        assert!(session.0.lock().unwrap().reply.is_none());
        assert!(session.answer(1, Some("stale".into())).is_err());
    }
}
