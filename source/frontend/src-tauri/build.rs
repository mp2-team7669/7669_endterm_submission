fn main() {
    // Android links nodejs-mobile's libnode.so (src/embedded_node.rs), which
    // scripts/prepare-android.mjs puts in the APK's jniLibs.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        let abi = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
            Ok("aarch64") => "arm64-v8a",
            Ok("x86_64") => "x86_64",
            Ok("arm") => "armeabi-v7a",
            _ => "unsupported",
        };
        let libs = std::path::Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap_or_default())
            .join("gen/android/app/src/main/jniLibs")
            .join(abi);
        println!("cargo:rustc-link-search=native={}", libs.display());
        println!(
            "cargo:rerun-if-changed={}",
            libs.join("libnode.so").display()
        );
        println!(
            "cargo:rerun-if-changed={}",
            libs.join("libpaws_whisper.so").display()
        );
    }
    let windows_msvc = std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc");
    if !windows_msvc {
        tauri_build::build();
        return;
    }

    // tauri-build only gives the app binary a manifest. Test harnesses also link
    // comctl32's TaskDialogIndirect and fail to start without one
    // (STATUS_ENTRYPOINT_NOT_FOUND), so embed the same manifest in every binary.
    let attributes = tauri_build::Attributes::new()
        .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
    tauri_build::try_build(attributes).expect("failed to run tauri-build");

    let manifest = std::env::current_dir()
        .expect("no current dir")
        .join("windows-app-manifest.xml");
    println!("cargo:rerun-if-changed={}", manifest.display());
    println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
}
