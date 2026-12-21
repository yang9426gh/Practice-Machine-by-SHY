"use client";

export type LyricLine = { time: number; text: string };
export type LyricsState = {
  lines: LyricLine[];
  offsetMs: number;
  lrc: string;
  source?: string;
} | null;
export function SingLyrics({
  lyrics,
  lyricsShow,
  lyricLines,
  lyricActiveIdx,
}: {
  lyrics: LyricsState;
  lyricsShow: boolean;
  lyricLines: LyricLine[];
  lyricActiveIdx: number;
}) {
  return (
        <div className="absolute top-24 left-8 right-8 text-center pointer-events-none">
          {lyrics && lyricsShow && lyricActiveIdx >= 0 ? (
            <div className="space-y-2">
              {lyricActiveIdx > 0 ? (
                <div
                  className="text-2xl text-zinc-400 truncate"
                  style={{ textShadow: "0 0 4px #000, 0 0 10px rgba(0,0,0,0.9)" }}
                >
                  {lyricLines[lyricActiveIdx - 1].text}
                </div>
              ) : null}
              <div
                className="text-5xl font-bold text-white break-keep"
                style={{
                  textShadow:
                    "-2px -2px 0 #000, 2px -2px 0 #000, -2px 2px 0 #000, 2px 2px 0 #000, -2px 0 0 #000, 2px 0 0 #000, 0 -2px 0 #000, 0 2px 0 #000, 0 4px 16px rgba(0,0,0,0.8)",
                }}
              >
                {lyricLines[lyricActiveIdx].text}
              </div>
              {lyricActiveIdx + 1 < lyricLines.length ? (
                <div
                  className="text-2xl text-zinc-300 truncate"
                  style={{ textShadow: "0 0 4px #000, 0 0 10px rgba(0,0,0,0.9)" }}
                >
                  {lyricLines[lyricActiveIdx + 1].text}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
  );
}
