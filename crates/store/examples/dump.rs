//! Debug helper: print the history rows in a db file. `cargo run -p movo-store --example dump -- <path>`
use movo_store::Store;

fn main() -> anyhow::Result<()> {
    let path = std::env::args().nth(1).expect("usage: dump <db-path>");
    let store = Store::open(path)?;
    let items = store.list(50)?;
    println!("{} item(s):", items.len());
    for it in items {
        let flag = if it.is_sensitive { " [SENSITIVE]" } else { "" };
        let src = it.source_app.as_deref().unwrap_or("?");
        println!("  [{}]{} <{}> {}", it.kind, flag, src, it.preview_text);
    }
    Ok(())
}
