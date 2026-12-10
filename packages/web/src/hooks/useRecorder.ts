import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api/index.js";

export const MAX_RECORDING_SECONDS = 120;

export interface RecorderOptions {
  onTranscript: (text: string) => void;
  onError: (error: unknown) => void;
}

export interface RecorderState {
  isRecording: boolean;
  isUploading: boolean;
  elapsedSeconds: number;
  start: () => void;
  stop: () => void;
}

export function recorderMimeType(mediaRecorder: Pick<typeof MediaRecorder, "isTypeSupported"> = MediaRecorder): string {
  if (mediaRecorder.isTypeSupported("audio/webm;codecs=opus")) return "audio/webm;codecs=opus";
  if (mediaRecorder.isTypeSupported("audio/mp4")) return "audio/mp4";
  if (mediaRecorder.isTypeSupported("audio/webm")) return "audio/webm";
  return "audio/mp4";
}

/** getUserMedia rejects with English DOMExceptions; say what happened in Chinese. */
export function recorderErrorMessage(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "没有麦克风权限，请在系统设置里允许使用麦克风";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "没有找到麦克风";
  if (name === "NotReadableError" || name === "AbortError") return "麦克风无法使用，可能被其他应用占用";
  return error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : "语音输入失败，请稍后重试";
}

function filenameForMimeType(mimeType: string): string {
  return mimeType.startsWith("audio/mp4") ? "voice.mp4" : "voice.webm";
}

export function useRecorder(options: RecorderOptions): RecorderState {
  const [isRecording, setIsRecording] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const acquisitionRef = useRef<symbol | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const mountedRef = useRef(true);
  const stopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAtRef = useRef(0);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const clearTimers = useCallback(() => {
    if (stopTimerRef.current !== null) clearTimeout(stopTimerRef.current);
    if (elapsedTimerRef.current !== null) clearInterval(elapsedTimerRef.current);
    stopTimerRef.current = null;
    elapsedTimerRef.current = null;
  }, []);

  const releaseStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, []);

  const stop = useCallback(() => {
    acquisitionRef.current = null;
    clearTimers();
    const recorder = recorderRef.current;
    if (recorder !== null && recorder.state !== "inactive") recorder.stop();
    else releaseStream();
  }, [clearTimers, releaseStream]);

  const start = useCallback(() => {
    if (recorderRef.current !== null || acquisitionRef.current !== null || isUploading) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      optionsRef.current.onError(new Error("浏览器不支持录音"));
      return;
    }
    const acquisition = Symbol();
    // Keep the recording's destination even if the caller changes conversations meanwhile.
    const onTranscript = optionsRef.current.onTranscript;
    acquisitionRef.current = acquisition;
    void navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
      if (!mountedRef.current || acquisitionRef.current !== acquisition) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      const mimeType = recorderMimeType(MediaRecorder);
      const recorder = new MediaRecorder(stream, { mimeType });
      recorderRef.current = recorder;
      chunksRef.current = [];
      startedAtRef.current = Date.now();
      setElapsedSeconds(0);
      setIsRecording(true);
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onerror = (event) => optionsRef.current.onError(event.error ?? new Error("录音失败"));
      recorder.onstop = () => {
        clearTimers();
        recorderRef.current = null;
        releaseStream();
        if (mountedRef.current) {
          setIsRecording(false);
          setElapsedSeconds(Math.min(MAX_RECORDING_SECONDS, Math.ceil((Date.now() - startedAtRef.current) / 1000)));
          const blob = new Blob(chunksRef.current, { type: mimeType });
          chunksRef.current = [];
          if (blob.size > 0) {
            setIsUploading(true);
            void api.transcribeAudio(blob, filenameForMimeType(mimeType)).then((result) => {
              if (mountedRef.current) onTranscript(result.text);
            }).catch((error: unknown) => {
              if (mountedRef.current) optionsRef.current.onError(error);
            }).finally(() => {
              if (mountedRef.current) setIsUploading(false);
            });
          }
        } else {
          chunksRef.current = [];
        }
      };
      recorder.start();
      elapsedTimerRef.current = setInterval(() => {
        if (mountedRef.current) setElapsedSeconds(Math.min(MAX_RECORDING_SECONDS, Math.floor((Date.now() - startedAtRef.current) / 1000)));
      }, 250);
      stopTimerRef.current = setTimeout(stop, MAX_RECORDING_SECONDS * 1000);
    }).catch((error: unknown) => {
      if (acquisitionRef.current !== acquisition) return;
      clearTimers();
      recorderRef.current = null;
      releaseStream();
      chunksRef.current = [];
      if (mountedRef.current) {
        setIsRecording(false);
        optionsRef.current.onError(error);
      }
    }).finally(() => {
      if (acquisitionRef.current === acquisition) acquisitionRef.current = null;
    });
  }, [isUploading, releaseStream, stop, clearTimers]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      acquisitionRef.current = null;
      clearTimers();
      const recorder = recorderRef.current;
      if (recorder !== null && recorder.state !== "inactive") recorder.stop();
      releaseStream();
    };
  }, [clearTimers, releaseStream]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const stopWhenHidden = (): void => {
      if (document.hidden) stop();
    };
    const stopOnPageHide = (): void => stop();
    document.addEventListener("visibilitychange", stopWhenHidden);
    window.addEventListener("pagehide", stopOnPageHide);
    return () => {
      document.removeEventListener("visibilitychange", stopWhenHidden);
      window.removeEventListener("pagehide", stopOnPageHide);
    };
  }, [stop]);

  return { isRecording, isUploading, elapsedSeconds, start, stop };
}
