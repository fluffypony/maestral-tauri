fn main() {
    stage_debug_sidecar();
    tauri_build::build()
}

fn stage_debug_sidecar() {
    use std::env;
    use std::fs;
    use std::path::PathBuf;

    if env::var("PROFILE").as_deref() != Ok("debug") {
        return;
    }

    let Ok(target) = env::var("TARGET") else {
        return;
    };
    let suffix = if target.contains("windows") {
        ".exe"
    } else {
        ""
    };
    let path = PathBuf::from("binaries").join(format!("maestral-ng-{target}{suffix}"));
    if path.exists() {
        return;
    }

    fs::create_dir_all("binaries").expect("could not create the sidecar directory");
    fs::write(&path, b"#!/bin/sh\nexit 1\n").expect("could not create the debug sidecar stub");

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755))
            .expect("could not make the debug sidecar executable");
    }
}
