//! REQUIRED_SCHEMA = highest NNN in ../migrations/NNN_*.sql (1 when there are none). Spec S1.
use std::{env, fs, path::Path};

fn main() {
    let dir = Path::new("../migrations");
    println!("cargo:rerun-if-changed=../migrations");
    let mut required = 1u32;
    if let Ok(entries) = fs::read_dir(dir) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.ends_with(".sql") && name.len() > 4 && name.as_bytes()[3] == b'_' {
                if let Ok(n) = name[..3].parse::<u32>() {
                    required = required.max(n);
                }
            }
        }
    }
    let out = Path::new(&env::var("OUT_DIR").unwrap()).join("required_schema.rs");
    fs::write(out, format!("pub const REQUIRED_SCHEMA: i64 = {required};\n")).unwrap();
}
