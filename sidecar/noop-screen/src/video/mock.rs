//! Built-in spec-compliant Annex-B H.264 Constrained Baseline synthetic source (`--source mock`).
//!
//! Generates valid SPS + PPS + IDR frames using I_PCM macroblocks (no external encoder required)
//! with an animated color bar pattern, immediate IDR on `force_keyframe()`, and dynamic FPS/bitrate.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::sync::mpsc;

use super::{EncodedFrame, VideoSource};

struct BitWriter {
    bytes: Vec<u8>,
    cur: u8,
    bits: u8,
}

impl BitWriter {
    fn new() -> Self {
        Self { bytes: Vec::new(), cur: 0, bits: 0 }
    }

    fn write_bit(&mut self, bit: u32) {
        self.cur = (self.cur << 1) | ((bit & 1) as u8);
        self.bits += 1;
        if self.bits == 8 {
            self.bytes.push(self.cur);
            self.cur = 0;
            self.bits = 0;
        }
    }

    fn write_bits(&mut self, val: u32, count: u8) {
        for i in (0..count).rev() {
            self.write_bit((val >> i) & 1);
        }
    }

    fn write_ue(&mut self, val: u32) {
        let code = val + 1;
        let len = 32 - code.leading_zeros();
        for _ in 0..(len - 1) {
            self.write_bit(0);
        }
        self.write_bits(code, len as u8);
    }

    fn write_se(&mut self, val: i32) {
        let code = if val <= 0 {
            (-2 * val) as u32
        } else {
            (2 * val - 1) as u32
        };
        self.write_ue(code);
    }

    fn byte_align_zero(&mut self) {
        while self.bits != 0 {
            self.write_bit(0);
        }
    }

    fn write_byte_aligned(&mut self, b: u8) {
        debug_assert_eq!(self.bits, 0);
        self.bytes.push(b);
    }

    fn rbsp_trailing_bits(&mut self) {
        self.write_bit(1);
        self.byte_align_zero();
    }

    fn finish_rbsp(&mut self) -> Vec<u8> {
        self.rbsp_trailing_bits();
        std::mem::take(&mut self.bytes)
    }
}

/// Insert H.264 emulation prevention bytes (`00 00 0x` -> `00 00 03 0x`) and prepend Annex-B start code.
fn wrap_nalu(nal_header: u8, rbsp: &[u8], out: &mut Vec<u8>) {
    out.extend_from_slice(&[0, 0, 0, 1, nal_header]);
    let mut zeros = 0u32;
    for &b in rbsp {
        if zeros >= 2 && b <= 3 {
            out.push(3);
            zeros = 0;
        }
        out.push(b);
        if b == 0 {
            zeros += 1;
        } else {
            zeros = 0;
        }
    }
}

/// Build an H.264 Constrained Baseline SPS NAL unit (`profile_idc=66, constraint_set0=1, constraint_set1=1, level_idc=30`).
pub fn build_sps(width: u32, height: u32) -> Vec<u8> {
    assert_eq!(width % 16, 0, "width must be a multiple of 16");
    assert_eq!(height % 16, 0, "height must be a multiple of 16");
    let mb_w = width / 16;
    let mb_h = height / 16;

    let mut bw = BitWriter::new();
    bw.write_bits(66, 8); // profile_idc: Baseline
    bw.write_bits(0xC0, 8); // constraint_set0_flag=1, constraint_set1_flag=1 (Constrained Baseline)
    bw.write_bits(30, 8); // level_idc: 3.0
    bw.write_ue(0); // seq_parameter_set_id
    bw.write_ue(0); // log2_max_frame_num_minus4 (max_frame_num = 16)
    bw.write_ue(2); // pic_order_cnt_type = 2 (no POC in slice header)
    bw.write_ue(1); // max_num_ref_frames = 1
    bw.write_bit(0); // gaps_in_frame_num_value_allowed_flag
    bw.write_ue(mb_w - 1); // pic_width_in_mbs_minus1
    bw.write_ue(mb_h - 1); // pic_height_in_map_units_minus1
    bw.write_bit(1); // frame_mbs_only_flag
    bw.write_bit(0); // direct_8x8_inference_flag
    bw.write_bit(0); // frame_cropping_flag
    bw.write_bit(0); // vui_parameters_present_flag

    let rbsp = bw.finish_rbsp();
    let mut out = Vec::with_capacity(rbsp.len() + 5);
    wrap_nalu(0x67, &rbsp, &mut out); // nal_ref_idc=3, nal_unit_type=7 (SPS)
    out
}

/// Build a matching H.264 Baseline PPS NAL unit.
pub fn build_pps() -> Vec<u8> {
    let mut bw = BitWriter::new();
    bw.write_ue(0); // pic_parameter_set_id
    bw.write_ue(0); // seq_parameter_set_id
    bw.write_bit(0); // entropy_coding_mode_flag (CAVLC)
    bw.write_bit(0); // bottom_field_pic_order_in_frame_present_flag
    bw.write_ue(0); // num_slice_groups_minus1
    bw.write_ue(0); // num_ref_idx_l0_default_active_minus1
    bw.write_ue(0); // num_ref_idx_l1_default_active_minus1
    bw.write_bit(0); // weighted_pred_flag
    bw.write_bits(0, 2); // weighted_bipred_idc
    bw.write_se(0); // pic_init_qp_minus26
    bw.write_se(0); // pic_init_qs_minus26
    bw.write_se(0); // chroma_qp_index_offset
    bw.write_bit(0); // deblocking_filter_control_present_flag
    bw.write_bit(0); // constrained_intra_pred_flag
    bw.write_bit(0); // redundant_pic_cnt_present_flag

    let rbsp = bw.finish_rbsp();
    let mut out = Vec::with_capacity(rbsp.len() + 5);
    wrap_nalu(0x68, &rbsp, &mut out); // nal_ref_idc=3, nal_unit_type=8 (PPS)
    out
}

/// Build an Annex-B IDR frame encoded with valid I_PCM macroblocks showing animated color bars.
pub fn build_idr_frame(width: u32, height: u32, frame_idx: u64, idr_pic_id: u32) -> Vec<u8> {
    let mb_w = width / 16;
    let mb_h = height / 16;
    let mut bw = BitWriter::new();

    // Slice header for IDR (nal_unit_type = 5)
    bw.write_ue(0); // first_mb_in_slice
    bw.write_ue(7); // slice_type = I (all slices I)
    bw.write_ue(0); // pic_parameter_set_id
    bw.write_bits(0, 4); // frame_num (must be 0 for IDR)
    bw.write_ue(idr_pic_id & 0xFFFF); // idr_pic_id
    // pic_order_cnt_type == 2 => no POC fields
    // dec_ref_pic_marking for IDR:
    bw.write_bit(0); // no_output_of_prior_pics_flag
    bw.write_bit(0); // long_term_reference_flag
    bw.write_se(0); // slice_qp_delta

    // Animated SMPTE-style color bars (Y, U, V)
    const BARS: [(u8, u8, u8); 8] = [
        (235, 128, 128), // white
        (210, 16, 146),  // yellow
        (170, 166, 16),  // cyan
        (145, 54, 34),   // green
        (106, 202, 222), // magenta
        (81, 90, 240),   // red
        (41, 240, 110),  // blue
        (16, 128, 128),  // black
    ];

    let shift = (frame_idx as u32) % mb_w;
    let scan_row = (frame_idx as u32) % mb_h;

    for mb_y in 0..mb_h {
        for mb_x in 0..mb_w {
            bw.write_ue(25); // mb_type = I_PCM (spec Table 7-11)
            bw.byte_align_zero();
            let bar = BARS[((mb_x + shift) % mb_w * 8 / mb_w) as usize];
            let (y, u, v) = if mb_y == scan_row {
                (235u8, 128u8, 128u8)
            } else {
                bar
            };
            // 256 luma samples (16x16)
            for _ in 0..256 {
                bw.write_byte_aligned(y);
            }
            // 64 Cb samples (8x8)
            for _ in 0..64 {
                bw.write_byte_aligned(u);
            }
            // 64 Cr samples (8x8)
            for _ in 0..64 {
                bw.write_byte_aligned(v);
            }
        }
    }

    let rbsp = bw.finish_rbsp();
    let mut out = Vec::with_capacity(rbsp.len() + 64);
    out.extend_from_slice(&build_sps(width, height));
    out.extend_from_slice(&build_pps());
    wrap_nalu(0x65, &rbsp, &mut out); // nal_ref_idc=3, nal_unit_type=5 (IDR)
    out
}

/// Build a non-IDR P access unit in which every macroblock is skipped (valid for the SPS/PPS above).
pub fn build_p_skip_frame(width: u32, height: u32, frame_num: u32) -> Vec<u8> {
    let mut bw = BitWriter::new();
    bw.write_ue(0); // first_mb_in_slice
    bw.write_ue(5); // slice_type = P (all slices P)
    bw.write_ue(0); // pic_parameter_set_id
    bw.write_bits(frame_num & 0xF, 4); // frame_num (log2_max_frame_num = 4)
    bw.write_bit(0); // num_ref_idx_active_override_flag
    bw.write_bit(0); // ref_pic_list_modification_flag_l0
    bw.write_bit(0); // adaptive_ref_pic_marking_mode_flag (nal_ref_idc != 0)
    bw.write_se(0); // slice_qp_delta
    bw.write_ue((width / 16) * (height / 16)); // mb_skip_run covers the whole picture
    let rbsp = bw.finish_rbsp();
    let mut out = Vec::with_capacity(rbsp.len() + 5);
    wrap_nalu(0x41, &rbsp, &mut out); // nal_ref_idc=2, nal_unit_type=1
    out
}

pub struct MockVideoSource {
    on_demand: bool,
    width: u32,
    height: u32,
    fps: Arc<AtomicU32>,
    bitrate_kbps: Arc<AtomicU32>,
    force_kf: Arc<AtomicBool>,
    keyframes_emitted: Arc<AtomicU64>,
    running: Arc<AtomicBool>,
    task: Option<tokio::task::JoinHandle<()>>,
}

#[allow(dead_code)]
impl MockVideoSource {
    pub fn new(width: u32, height: u32) -> Self {
        let w = (width.max(16) / 16) * 16;
        let h = (height.max(16) / 16) * 16;
        Self {
            on_demand: false,
            width: w,
            height: h,
            fps: Arc::new(AtomicU32::new(30)),
            bitrate_kbps: Arc::new(AtomicU32::new(2000)),
            force_kf: Arc::new(AtomicBool::new(true)),
            keyframes_emitted: Arc::new(AtomicU64::new(0)),
            running: Arc::new(AtomicBool::new(false)),
            task: None,
        }
    }

    /// Keyframes only at start and after `force_keyframe()` (other frames are skipped P pictures).
    pub fn new_on_demand(width: u32, height: u32) -> Self {
        let mut s = Self::new(width, height);
        s.on_demand = true;
        s
    }

    pub fn keyframe_count(&self) -> u64 {
        self.keyframes_emitted.load(Ordering::Relaxed)
    }

    pub fn current_fps(&self) -> u32 {
        self.fps.load(Ordering::Relaxed)
    }

    pub fn current_bitrate_kbps(&self) -> u32 {
        self.bitrate_kbps.load(Ordering::Relaxed)
    }
}

impl VideoSource for MockVideoSource {
    fn start(
        &mut self,
        fps: u32,
        bitrate_kbps: u32,
        tx: mpsc::Sender<EncodedFrame>,
    ) -> Result<(), String> {
        self.stop();
        self.fps.store(fps.clamp(5, 120), Ordering::Relaxed);
        self.bitrate_kbps.store(bitrate_kbps.clamp(250, 30_000), Ordering::Relaxed);
        self.force_kf.store(true, Ordering::Relaxed);
        self.running.store(true, Ordering::Relaxed);

        let w = self.width;
        let h = self.height;
        let fps_ref = self.fps.clone();
        let force_ref = self.force_kf.clone();
        let kf_count = self.keyframes_emitted.clone();
        let running = self.running.clone();
        let on_demand = self.on_demand;

        self.task = Some(tokio::spawn(async move {
            let start = Instant::now();
            let mut idx = 0u64;
            let mut idr_id = 0u32;
            let mut p_num = 0u32;
            while running.load(Ordering::Relaxed) {
                let target_fps = fps_ref.load(Ordering::Relaxed).clamp(5, 120);
                let forced = force_ref.swap(false, Ordering::Relaxed);
                // Default: every frame is a self-contained I_PCM IDR so any decoder recovers immediately.
                // On-demand: IDR only for the first frame / after a keyframe request, skipped P frames otherwise.
                let is_key = !on_demand || forced || idx == 0;
                let data = if is_key {
                    p_num = 0;
                    let d = build_idr_frame(w, h, idx, idr_id);
                    idr_id = idr_id.wrapping_add(1);
                    kf_count.fetch_add(1, Ordering::Relaxed);
                    d
                } else {
                    p_num = (p_num + 1) & 0xF;
                    build_p_skip_frame(w, h, p_num)
                };
                idx += 1;

                let frame = EncodedFrame {
                    data,
                    timestamp_us: start.elapsed().as_micros() as u64,
                    is_keyframe: is_key,
                    width: w,
                    height: h,
                };
                if tx.send(frame).await.is_err() {
                    break;
                }

                // Cap mock sleep to stay smooth without overwhelming the RTP queue in tests.
                let sleep_ms = (1000 / target_fps.min(60)).max(16) as u64;
                tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
            }
        }));
        Ok(())
    }

    fn force_keyframe(&self) {
        self.force_kf.store(true, Ordering::Relaxed);
    }

    fn reconfigure(&self, fps: u32, bitrate_kbps: u32) {
        self.fps.store(fps.clamp(5, 120), Ordering::Relaxed);
        self.bitrate_kbps.store(bitrate_kbps.clamp(250, 30_000), Ordering::Relaxed);
        if !self.on_demand {
            self.force_kf.store(true, Ordering::Relaxed);
        }
    }

    fn stop(&mut self) {
        self.running.store(false, Ordering::Relaxed);
        if let Some(h) = self.task.take() {
            h.abort();
        }
    }

    fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    fn name(&self) -> &'static str {
        "mock"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::video::contains_idr;

    #[test]
    fn mock_h264_emits_valid_sps_pps_idr() {
        let au = build_idr_frame(160, 128, 0, 0);
        assert!(au.starts_with(&[0, 0, 0, 1, 0x67]));
        assert!(contains_idr(&au));

        // Ensure NAL unit types 7 (SPS), 8 (PPS), 5 (IDR) are all present
        let mut types = Vec::new();
        for i in 0..au.len().saturating_sub(4) {
            if au[i..i + 4] == [0, 0, 0, 1] {
                types.push(au[i + 4] & 0x1F);
            }
        }
        assert!(types.contains(&7), "missing SPS");
        assert!(types.contains(&8), "missing PPS");
        assert!(types.contains(&5), "missing IDR");
    }

    #[test]
    fn mock_h264_decodes_with_ffmpeg_if_installed() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let Ok(mut child) = Command::new("ffmpeg")
            .args(["-v", "error", "-f", "h264", "-i", "pipe:0", "-f", "null", "-"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
        else {
            return; // ffmpeg not installed
        };
        {
            let stdin = child.stdin.as_mut().unwrap();
            for i in 0..5u64 {
                stdin.write_all(&build_idr_frame(160, 128, i, i as u32)).unwrap();
            }
        }
        let out = child.wait_with_output().unwrap();
        assert!(
            out.status.success(),
            "ffmpeg failed to decode mock H.264: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}
