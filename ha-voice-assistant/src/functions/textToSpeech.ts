import {
  SpeechConfig,
  AudioConfig,
  SpeechSynthesizer,
  SpeechSynthesisOutputFormat,
  ResultReason,
} from "microsoft-cognitiveservices-speech-sdk";
import { getSpeechToken } from "../utils/config";

interface TextToSpeechOptions {
  text: string;
  fileName?: string;
  voice?: string;
}

interface TextToSpeechResult {
  success: boolean;
  message: string;
  audioBuffer?: ArrayBuffer;
  filePath?: string;
}

// Default Dragon HD voice (MAI-Voice-1)
const DEFAULT_VOICE = "en-US-Ava:DragonHDLatestNeural";

export const synthesizeTextToSpeech = async (
  options: TextToSpeechOptions
): Promise<TextToSpeechResult> => {
  const {
    text,
    fileName = `speech.mp3`,
    voice = DEFAULT_VOICE,
  } = options;

  try {
    const { token, region } = await getSpeechToken();

    if (!token || !region) {
      return {
        success: false,
        message:
          "Speech token or service region not set. Please check your .env file.",
      };
    }

    const speechConfig = SpeechConfig.fromAuthorizationToken(token, region);

    speechConfig.speechSynthesisOutputFormat =
      SpeechSynthesisOutputFormat.Audio16Khz128KBitRateMonoMp3;

    speechConfig.speechSynthesisVoiceName = voice;

    // Dragon HD voices don't support <prosody> — use simple SSML with <voice> only
    const ssmlText = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US"><voice name="${voice}">${text}</voice></speak>`;

    const audioConfig = AudioConfig.fromAudioFileOutput(fileName);
    const synthesizer = new SpeechSynthesizer(speechConfig, audioConfig);

    return new Promise((resolve) => {
      synthesizer.speakSsmlAsync(
        ssmlText,
        (result) => {
          if (result.reason === ResultReason.SynthesizingAudioCompleted) {
            console.log(
              `Speech synthesis completed. Audio saved to ${fileName}`
            );
            resolve({
              success: true,
              message: `Audio successfully synthesized and saved to ${fileName}`,
              audioBuffer: result.audioData,
              filePath: fileName,
            });
          } else {
            console.error(`Speech synthesis failed: ${result.errorDetails}`);
            resolve({
              success: false,
              message: `Speech synthesis failed: ${result.errorDetails}`,
            });
          }
          synthesizer.close();
        },
        (error) => {
          console.error("Error during speech synthesis:", error);
          resolve({
            success: false,
            message: `Error during speech synthesis: ${error}`,
          });
          synthesizer.close();
        }
      );
    });
  } catch (error) {
    console.error("Error setting up text-to-speech:", error);
    return {
      success: false,
      message: `Error setting up text-to-speech: ${error}`,
    };
  }
};

// Passing null disables the browser SDK's default speaker. Only our queue
// should play the returned buffer.
export async function synthesizeTextToBuffer(
  { text, voice = DEFAULT_VOICE }: Omit<TextToSpeechOptions, "fileName">,
  signal?: AbortSignal,
): Promise<TextToSpeechResult> {
  const { token, region } = await getSpeechToken(signal);
  signal?.throwIfAborted();
  const config = SpeechConfig.fromAuthorizationToken(token, region);
  config.speechSynthesisOutputFormat = SpeechSynthesisOutputFormat.Audio16Khz128KBitRateMonoMp3;
  config.speechSynthesisVoiceName = voice;
  const synthesizer = new SpeechSynthesizer(config, null);
  let cancel: (() => void) | undefined;
  try {
    return await new Promise<TextToSpeechResult>((resolve, reject) => {
      cancel = () => reject(signal?.reason);
      signal?.addEventListener("abort", cancel, { once: true });
      synthesizer.speakTextAsync(text, result => {
        if (result.reason !== ResultReason.SynthesizingAudioCompleted) {
          reject(new Error("Speech synthesis failed"));
          return;
        }
        resolve({ success: true, message: "Audio ready", audioBuffer: result.audioData });
      }, reject);
    });
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
    synthesizer.close();
  }
}

// Dragon HD voices available for MAI-Voice-1
export const availableVoices = {
  "en-US": [
    "en-US-Ava:DragonHDLatestNeural",
    "en-US-Andrew:DragonHDLatestNeural",
    "en-US-Aria:DragonHDLatestNeural",
    "en-US-Brian:DragonHDLatestNeural",
    "en-US-Davis:DragonHDLatestNeural",
    "en-US-Emma:DragonHDLatestNeural",
    "en-US-Jenny:DragonHDLatestNeural",
    "en-US-Nova:DragonHDLatestNeural",
    "en-US-Steffan:DragonHDLatestNeural",
  ],
};
