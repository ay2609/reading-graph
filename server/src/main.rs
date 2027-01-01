use clap::Parser;
use kg_server::{app, open_db, AppState, Error};
use std::path::PathBuf;

#[derive(Parser)]
#[command(about = "Knowledge-graph API + web UI server")]
struct Args {
    /// SQLite database written by the pipeline
    #[arg(long, env = "KG_DB", default_value = "var/kg.db")]
    db: PathBuf,
    /// Folder holding the PDFs (items.pdf_path is relative to it)
    #[arg(long, env = "KG_PAPERS", default_value = "var/papers")]
    papers: String,
    /// Folder holding the Docling markdown (items.text_path is relative to it)
    #[arg(long, env = "KG_TEXT", default_value = "var/text")]
    text: String,
    /// Built web UI
    #[arg(long, env = "KG_WEB", default_value = "web/dist")]
    web: PathBuf,
    /// Listen address (localhost by default)
    #[arg(long, env = "KG_ADDR", default_value = "127.0.0.1:8790")]
    addr: String,
}

fn expand_home(p: &str) -> PathBuf {
    match (p.strip_prefix("~/"), std::env::var_os("HOME")) {
        (Some(rest), Some(home)) => PathBuf::from(home).join(rest),
        _ => PathBuf::from(p),
    }
}

#[tokio::main]
async fn main() {
    let args = Args::parse();
    let conn = match open_db(&args.db) {
        Ok(c) => c,
        Err(e @ Error::SchemaTooOld { .. }) => {
            eprintln!("kg-server: {e}");
            std::process::exit(2);
        }
        Err(e) => {
            eprintln!("kg-server: cannot open {}: {e}", args.db.display());
            std::process::exit(1);
        }
    };
    let papers = expand_home(&args.papers);
    let text = expand_home(&args.text);
    let listener = match tokio::net::TcpListener::bind(&args.addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("kg-server: cannot listen on {}: {e}", args.addr);
            std::process::exit(1);
        }
    };
    println!("kg-server: http://{} (db {}, papers {}, text {}, web {})", listener.local_addr().unwrap(), args.db.display(), papers.display(), text.display(), args.web.display());
    if let Err(e) = axum::serve(listener, app(AppState::new(conn, papers, text, args.web))).await {
        eprintln!("kg-server: {e}");
        std::process::exit(1);
    }
}
