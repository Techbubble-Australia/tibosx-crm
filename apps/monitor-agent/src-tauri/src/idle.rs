//! Detect user idle from lack of mouse / keyboard input.

use std::time::Duration;

/// Seconds since the last keyboard or mouse event. `None` if the OS query fails.
pub fn seconds_since_input() -> Option<u64> {
    match user_idle::UserIdle::get_time() {
        Ok(idle) => Some(idle.as_seconds()),
        Err(err) => {
            eprintln!("[monitor-agent] idle probe failed: {err}");
            None
        }
    }
}

/// True when no mouse/keyboard input for at least `threshold` seconds.
/// On probe failure, treat as not idle (avoid over-counting idle).
pub fn is_idle(threshold: Duration) -> bool {
    let Some(secs) = seconds_since_input() else {
        return false;
    };
    Duration::from_secs(secs) >= threshold
}
