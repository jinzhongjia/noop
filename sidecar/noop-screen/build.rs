fn main() {
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=src/video/macos_bridge.m");
        println!("cargo:rerun-if-changed=src/input/macos_bridge.m");
        cc::Build::new()
            .file("src/video/macos_bridge.m")
            .file("src/input/macos_bridge.m")
            .flag("-fobjc-arc")
            .flag("-mmacosx-version-min=12.3")
            .flag("-Wno-deprecated-declarations")
            .compile("noop_screen_macos");

        for fw in [
            "ScreenCaptureKit",
            "VideoToolbox",
            "CoreMedia",
            "CoreVideo",
            "CoreGraphics",
            "Foundation",
            "AppKit",
        ] {
            println!("cargo:rustc-link-lib=framework={fw}");
        }
    }
}
