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
    this.W = 2048;                    // 크로스페이드 윈도우 (samples)
    this.B = 8192;                    // 링 버퍼 (2^13 > 2W + 블록)
    this.mask = this.B - 1;
    this.bufs = [];                   // 채널별 링 버퍼
    this.writeIdx = 0;                // 0..B-1 순환
    this.t = 0;                       // 위상 카운터 0..W-1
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
          // 지연선 피치시프트: 읽기 지연이 시간에 따라 선형 이동, 두 탭 크로스페이드
          // 정수 스냅(반올림) 대신 선형 보간 — 스냅은 샘플 점프 → 클릭 노이즈 유발
          const d1 = (((1 - r) * this.t) % W + W) % W;
          const d2 = (d1 + half) % W;
          const w1 = Math.sin(Math.PI * d1 / W);
          const w2 = Math.sin(Math.PI * d2 / W);

          const p1 = wi - d1 - W + this.B;
          const i1 = Math.floor(p1);
          const f1 = p1 - i1;
          const s1 = buf[i1 & mask] * (1 - f1) + buf[(i1 + 1) & mask] * f1;

          const p2 = wi - d2 - W + this.B;
          const i2 = Math.floor(p2);
          const f2 = p2 - i2;
          const s2 = buf[i2 & mask] * (1 - f2) + buf[(i2 + 1) & mask] * f2;

          output[ch][i] = w1 * s1 + w2 * s2;
        }
      }

      this.writeIdx = (this.writeIdx + 1) & mask;
      this.t = (this.t + 1) % W;
    }

    return true;
  }
}

registerProcessor("pm-pitch-shift", PMPitchShift);
