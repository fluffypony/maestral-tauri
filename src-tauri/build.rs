fn main() {
    configure_macos_app_group();
    stage_debug_sidecar();
    tauri_build::build()
}

fn configure_macos_app_group() {
    use std::env;

    const GROUP_SUFFIX: &str = ".org.getmaestral.maestral";

    println!("cargo:rerun-if-env-changed=MAESTRAL_MACOS_APP_GROUP_ID");
    if env::var_os("CARGO_FEATURE_MACOS_APP_GROUP").is_none()
        || !env::var("TARGET").is_ok_and(|target| target.ends_with("-apple-darwin"))
    {
        return;
    }

    let group_id = env::var("MAESTRAL_MACOS_APP_GROUP_ID")
        .expect("MAESTRAL_MACOS_APP_GROUP_ID is required for the macOS App Group build");
    let team_id = group_id
        .strip_suffix(GROUP_SUFFIX)
        .expect("the macOS App Group ID has an invalid suffix");
    let valid_team_id = team_id.len() == 10
        && team_id
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit());
    assert!(
        valid_team_id,
        "the macOS App Group ID has an invalid team ID"
    );

    println!("cargo:rustc-env=MAESTRAL_MACOS_APP_GROUP_ID={group_id}");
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
