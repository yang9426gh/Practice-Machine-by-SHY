// PM Pitch Shift — AudioWorklet "내장 플러그인" (Sing Mode 전용)
// 지연선 2탭 크로스페이드 방식 (에너지 보존: w1²+w2²=1)
// - ratio=1 → 바이패스 (지연 0)
// - 템포 유지, 음정만 이동 (노래방 키변경)
// - 3 OS 동일 동작 (웹 표준, 네이티브 플러그인 불필요)
class PMPitchShift extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: "ratio",
        defaultValue: 1,
        minValue: 0.5,   // -12 semitones
        maxValue: 2,     // +12 semitones
        automationRate: "a-rate",
      },
    ];
  }

  constructor() {
    super();
    this.W = 4096;                    // 크로스페이드 윈도우 (samples) — 클수록 워블 감소
    this.B = 16384;                   // 링 버퍼 (2^14 > 2W + 블록)
    this.mask = this.B - 1;
    this.bufs = [];                   // 채널별 링 버퍼
    this.writeIdx = 0;                // 0..B-1 순환
    this.phase = 0;                   // 지연 위상 — 단조 누적 (모듈로는 매 샘플 적용)
  }

  // Cubic Hermite 보간 — 선형 대비 고역 왜곡 감소
  cubic(buf, pos) {
    const i0 = Math.floor(pos);
    const f = pos - i0;
    const mask = this.mask;
    const xm1 = buf[(i0 - 1) & mask];
    const x0 = buf[i0 & mask];
    const x1 = buf[(i0 + 1) & mask];
    const x2 = buf[(i0 + 2) & mask];
    const a = -0.5 * xm1 + 1.5 * x0 - 1.5 * x1 + 0.5 * x2;
    const b = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
    const c = -0.5 * xm1 + 0.5 * x1;
    return ((a * f + b) * f + c) * f + x0;
  }

  process(inputs, outputs, params) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const input = inputs[0];
    const nOut = output.length;
    const outLen = output[0].length;
    if (outLen === 0) return true;

    while (this.bufs.length < nOut) this.bufs.push(new Float32Array(this.B));

    const W = this.W;
    const mask = this.mask;
    const half = W / 2;
    const ratioArr = params.ratio;

    for (let i = 0; i < outLen; i++) {
      const r = ratioArr.length === 1 ? ratioArr[0] : ratioArr[i];
      const wi = this.writeIdx;

      for (let ch = 0; ch < nOut; ch++) {
        const inp = input && input.length ? input[Math.min(ch, input.length - 1)] : null;
        const s = inp ? inp[i] : 0;
        const buf = this.bufs[ch];
        buf[wi] = s;

        if (r === 1) {
          // 바이패스 — 원음 그대로 (추가 지연 없음)
          output[ch][i] = s;
        } else {
          // 지연선 피치시프트: 위상은 단조 누적 — 지연이 윈도우 전체를 순회할 때만
          // 크로스페이드 가중치가 0이 되어 점프가 들리지 않음 (t 주기 리셋 금지)
          this.phase += 1 - r;
          let d1 = this.phase % W;
          if (d1 < 0) d1 += W;
          const d2 = (d1 + half) % W;
          const w1 = Math.sin(Math.PI * d1 / W);
          const w2 = Math.sin(Math.PI * d2 / W);

          const p1 = wi - d1 - W + this.B;
          const s1 = this.cubic(buf, p1);
          const p2 = wi - d2 - W + this.B;
          const s2 = this.cubic(buf, p2);
          output[ch][i] = w1 * s1 + w2 * s2;
        }
      }

      this.writeIdx = (this.writeIdx + 1) & mask;
    }

    return true;
  }
}

registerProcessor("pm-pitch-shift", PMPitchShift);
