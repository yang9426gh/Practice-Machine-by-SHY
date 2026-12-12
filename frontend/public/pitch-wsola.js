// PM WSOLA Pitch Shift v2 — AudioWorklet (Sing Mode)
// 단일 탭 재생 + 스플라이스 시 WSOLA(상관분석) 점프 → doubling 없는 노래방 키변경
// - ratio=1 → 완전 바이패스
// - 템포 유지, 음정만 이동
class PMWsolaShift extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "ratio", defaultValue: 1, minValue: 0.5, maxValue: 2, automationRate: "a-rate" },
    ];
  }

  constructor() {
    super();
    this.B = 32768;
    this.mask = this.B - 1;
    this.bufs = [];
    this.writeIdx = 0;              // 누적 write 카운터
    this.v = 0;                     // 누적 read 좌표 (writeIdx와 같은 축)
    this.initialized = false;
    this.MIN_DELAY = 4096;
    this.MAX_DELAY = 12288;
    this.SEEK = 1024;                 // 스플라이스 탐색 범위 ±1024 (정밀도 ↑)
    this.CORR_LEN = 512;              // 상관분석 길이
    this.FADE = 256;                  // 스플라이스 크로스페이드 길이
    this.fadePos = -1;
    this.fadeOldOffset = 0;           // fade 중: 옛 탭 = v + fadeOldOffset
  }

  process(inputs, outputs, params) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const input = inputs[0];
    const nOut = output.length;
    const outLen = output[0].length;
    if (outLen === 0) return true;

    while (this.bufs.length < nOut) this.bufs.push(new Float32Array(this.B));
    const ratioArr = params.ratio;
    const mask = this.mask;

    for (let i = 0; i < outLen; i++) {
      const r = ratioArr.length === 1 ? ratioArr[0] : ratioArr[i];
      const wi = this.writeIdx;

      // 1) 입력 기록 (모든 채널)
      for (let ch = 0; ch < nOut; ch++) {
        const inp = input && input.length ? input[Math.min(ch, input.length - 1)] : null;
        this.bufs[ch][wi & mask] = inp ? inp[i] : 0;
      }

      if (r === 1) {
        // 바이패스 + 위상 재동기화
        for (let ch = 0; ch < nOut; ch++) {
          output[ch][i] = this.bufs[ch][wi & mask];
        }
        this.v = wi;
        this.initialized = wi > this.MAX_DELAY;
        this.fadePos = -1;
      } else if (!this.initialized) {
        // 초기 버퍼 적재 — 원음 그대로 출력, 위상 따라감
        for (let ch = 0; ch < nOut; ch++) {
          output[ch][i] = this.bufs[ch][wi & mask];
        }
        this.v = wi;
        if (wi > this.MAX_DELAY) this.initialized = true;
      } else {
        // 2) 스플라이스 검사 (지연이 한계 밖 && 페이드 중 아님)
        const delay = wi - this.v;
        if (this.fadePos < 0 && (delay > this.MAX_DELAY || delay < this.MIN_DELAY)) {
          this.doSplice(wi);
        }

        // 3) 읽기 (채널별 cubic 보간, fade 중이면 두 탭 혼합)
        const t = this.fadePos >= 0 ? this.fadePos / this.FADE : 1;
        for (let ch = 0; ch < nOut; ch++) {
          const buf = this.bufs[ch];
          const sNew = this.cubic(buf, this.v, mask);
          let val = sNew;
          if (this.fadePos >= 0) {
            const sOld = this.cubic(buf, this.v + this.fadeOldOffset, mask);
            val = sNew * t + sOld * (1 - t);
          }
          output[ch][i] = val;
        }
        if (this.fadePos >= 0) {
          this.fadePos++;
          if (this.fadePos >= this.FADE) this.fadePos = -1;
        }

        // 4) 읽기 포인터 전진
        this.v += r;
      }

      this.writeIdx++;
    }

    return true;
  }

  // WSOLA 스플라이스: jump = delay - target 을 기본으로, ±SEEK에서 최적 오프셋 검색
  doSplice(wi) {
    const mask = this.mask;
    const S = this.SEEK, C = this.CORR_LEN;
    const buf0 = this.bufs[0];
    const delay = wi - this.v;
    const target = (this.MIN_DELAY + this.MAX_DELAY) / 2;
    const jump = delay - target;   // v_new = v + jump + delta → delay_new ≈ target

    let bestDelta = 0;
    let bestErr = Infinity;
    const nCh = this.bufs.length; // 스테레오: 양채널 에러 합산 — L/R 정렬 불일치 클릭 방지
    for (let delta = -S; delta <= S; delta += 2) {
      let err = 0;
      const a0 = this.v;                  // 점프 전 재생 예정 파형 시작
      const b0 = this.v + jump + delta;   // 점프 후 파형 시작
      for (let k = 0; k < C; k += 2) {
        for (let ch = 0; ch < nCh; ch++) {
          const buf = this.bufs[ch];
          const df = buf[(a0 + k) & mask] - buf[(b0 + k) & mask];
          err += df * df;
        }
        if (err >= bestErr) break;
      }
      if (err < bestErr) { bestErr = err; bestDelta = delta; }
    }

    const oldRead = this.v;
    this.v = oldRead + jump + bestDelta;
    // 옛 탭 참조 오프셋: 새 좌표계에서 옛 읽기 위치까지의 거리 (양방향 점프 모두 페이드)
    this.fadeOldOffset = oldRead - this.v;
    if (Math.abs(this.fadeOldOffset) > 8192) this.fadePos = -1;
    else this.fadePos = 0;
  }

  // Cubic Hermite 보간 (링 버퍼, vPos는 누적 좌표 — 음수 인덱스 안전)
  cubic(buf, vPos, mask) {
    const fp = vPos - 1;                       // 1샘플 여유
    const i0 = Math.floor(fp);
    const f = fp - i0;
    const ii = ((i0 % this.B) + this.B) % this.B;
    const xm1 = buf[(ii + this.B - 1) % this.B];
    const x0 = buf[ii];
    const x1 = buf[(ii + 1) % this.B];
    const x2 = buf[(ii + 2) % this.B];
    const a = -0.5 * xm1 + 1.5 * x0 - 1.5 * x1 + 0.5 * x2;
    const b = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
    const c = -0.5 * xm1 + 0.5 * x1;
    return ((a * f + b) * f + c) * f + x0;
  }
}

registerProcessor("pm-wsola-shift", PMWsolaShift);
