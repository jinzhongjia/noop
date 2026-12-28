ghostty-vt.wasm: libghostty-vt 1.1.0 (ghostty-org/ghostty tag vt-1.1.0, MIT), wasm build, 875 KB.
sha256 88a0576be140e0e2202b8308973f72dc4a218a0802f3223593fadcb816a2101b
Loaded by src/ghostty.ts (embedded into the compiled binary via `with { type: "file" }`). No other native code.

Known limits of the snapshot (experiment): the formatter does not include the primary screen while the alternate screen is active, so after re-attaching inside vim/top, quitting it shows a blank primary grid (scrollback is kept) until the shell redraws; an escape sequence split exactly across the re-attach boundary is not completed. Set NOOP_TERM_SNAPSHOT=0 to use the raw replay instead.
