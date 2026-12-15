//! Read one verified ledger on stdin. Emit the state after each committed prefix.
use ds_sdk::{GoalReplay, replay_goal};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut ledger: GoalReplay = serde_json::from_reader(std::io::stdin().lock())?;
    for event in std::mem::take(&mut ledger.events) {
        ledger.events.push(event);
        println!("{}", serde_json::to_string(&replay_goal(&ledger)?)?);
    }
    Ok(())
}
