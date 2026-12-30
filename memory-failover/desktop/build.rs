use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=afterpage.ico");
    let dir = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::copy("afterpage.ico", dir.join("desk.ico")).unwrap();
    let version = env!("CARGO_PKG_VERSION");
    let numbers = format!(
        "{},{},{},0",
        env!("CARGO_PKG_VERSION_MAJOR"),
        env!("CARGO_PKG_VERSION_MINOR"),
        env!("CARGO_PKG_VERSION_PATCH")
    );
    let resources = format!(
        r#"#pragma code_page(65001)
1 ICON "desk.ico"
1 VERSIONINFO
FILEVERSION {numbers}
PRODUCTVERSION {numbers}
FILEOS 0x40004
FILETYPE 1
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "080404B0"
    BEGIN
      VALUE "FileDescription", "续页 · Afterpage\0"
      VALUE "FileVersion", "{version}\0"
      VALUE "InternalName", "MemoryDesk\0"
      VALUE "OriginalFilename", "MemoryDesk.exe\0"
      VALUE "ProductName", "续页 · Afterpage\0"
      VALUE "ProductVersion", "{version}\0"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x0804, 1200
  END
END
"#
    );
    fs::write(dir.join("desk.rc"), resources).unwrap();
    let kits = PathBuf::from(env::var_os("ProgramFiles(x86)").unwrap()).join("Windows Kits/10/bin");
    let rc = fs::read_dir(kits)
        .unwrap()
        .flatten()
        .map(|e| e.path().join("x64/rc.exe"))
        .filter(|p| p.is_file())
        .max()
        .expect("Windows SDK resource compiler");
    assert!(
        Command::new(rc)
            .current_dir(&dir)
            .args(["/nologo", "/fo", "desk.res", "desk.rc"])
            .status()
            .unwrap()
            .success()
    );
    println!("cargo:rustc-link-arg={}", dir.join("desk.res").display());
}
