import { useCallback, useEffect, useRef, useState } from "react";

export interface Block { sentences: string[] }
export interface Place { block: number; sentence: number }
const synth: SpeechSynthesis | undefined = typeof window !== "undefined" ? window.speechSynthesis : undefined;
export const canSpeak = !!synth && typeof SpeechSynthesisUtterance !== "undefined";

const RATE = "bitsin.voiceRate", VOICE = "bitsin.voiceName";
const kept = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const keep = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* storage unavailable */ } };

/**
 * Reads blocks aloud with the browser's own voices, a sentence at a time: a browser may stop in the middle of a long text, some can't
 * pause at all, and this way the page knows which sentence is heard. `onPlace` is told each new block.
 */
export function useSpeech(blocks: Block[], onPlace: (block: number) => void) {
  const [at, setAt] = useState<Place | null>(null);
  const [playing, setPlaying] = useState(false);
  const [problem, setProblem] = useState("");
  const [rate, setRate] = useState(() => Number(kept(RATE)) || 1);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [voice, setVoice] = useState(() => kept(VOICE) || "");
  const turn = useRef(0);
  const now = useRef({ blocks, rate, voice, voices, onPlace, at });
  now.current = { blocks, rate, voice, voices, onPlace, at };

  useEffect(() => {
    if (!canSpeak) return;
    const read = () => {
      const mine = navigator.language.slice(0, 2).toLowerCase();
      const near = (v: SpeechSynthesisVoice) => (v.lang.toLowerCase().startsWith(mine) ? 0 : v.lang.toLowerCase().startsWith("en") ? 1 : 2);
      setVoices([...synth!.getVoices()].sort((a, b) => near(a) - near(b) || a.name.localeCompare(b.name)));
    };
    read();
    synth!.addEventListener?.("voiceschanged", read);
    return () => synth!.removeEventListener?.("voiceschanged", read);
  }, []);

  const stop = useCallback(() => { turn.current += 1; if (canSpeak) synth!.cancel(); setPlaying(false); }, []);

  const play = useCallback((from: Place) => {
    if (!canSpeak) return;
    const mine = ++turn.current;
    synth!.cancel();
    setProblem("");
    setPlaying(true);
    const speak = (p: Place) => {
      if (turn.current !== mine) return;
      const { blocks: all, rate: speed, voice: name, voices: have, onPlace: told } = now.current;
      let { block, sentence } = p;
      while (block < all.length && sentence >= all[block].sentences.length) { block += 1; sentence = 0; }
      if (block >= all.length) { setPlaying(false); setAt(null); told(0); return; }
      if (sentence === 0 || p === from) told(block);
      setAt({ block, sentence });
      const u = new SpeechSynthesisUtterance(all[block].sentences[sentence]);
      u.rate = speed;
      const chosen = have.find((v) => v.name === name);
      if (chosen) { u.voice = chosen; u.lang = chosen.lang; }
      u.onend = () => speak({ block, sentence: sentence + 1 });
      u.onerror = (e) => {
        if (turn.current !== mine) return;
        setPlaying(false);
        if (e.error !== "canceled" && e.error !== "interrupted") setProblem("This browser’s voice stopped. Try another voice.");
      };
      synth!.speak(u);
    };
    speak(from);
  }, []);

  const skip = useCallback((by: 1 | -1) => {
    const { blocks: all, at: p } = now.current;
    if (!p) return;
    let { block, sentence } = p;
    sentence += by;
    if (sentence < 0) { block = Math.max(0, block - 1); sentence = p.block ? all[block].sentences.length - 1 : 0; }
    if (sentence >= all[block].sentences.length) { block += 1; sentence = 0; }
    if (block < all.length) play({ block, sentence });
  }, [play]);

  // Another speed or voice is heard from the sentence that is being read.
  const again = () => { const p = now.current.at; if (playing && p) setTimeout(() => play(p)); };
  const pickRate = (r: number) => { setRate(r); keep(RATE, String(r)); again(); };
  const pickVoice = (v: string) => { setVoice(v); keep(VOICE, v); again(); };

  // Leaving the page or showing another length ends it.
  useEffect(() => () => { turn.current += 1; if (canSpeak) synth!.cancel(); }, []);
  useEffect(() => { stop(); setAt(null); }, [blocks, stop]);

  return { at, playing, problem, rate, voices, voice, play, stop, skip, pickRate, pickVoice };
}
