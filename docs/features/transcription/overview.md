### Transcription Feature Overview

The transcription feature allows users to convert audio and video files into text transcripts. It supports a wide range of formats and handles both small recordings and large files through different processing paths.

#### Core Capabilities

- **Audio Transcription**: Supports MP3, WAV, M4A, WEBM, and other common audio formats.
- **Video Transcription**: Automatically extracts audio from video files (MP4, MKV, etc.) before transcription.
- **Real-time Voice Input**: Allows users to record voice directly in the chat interface with automatic silence detection.
- **Large File Support**: Processes files larger than 25MB by splitting them into chunks.
- **Multi-language Support**: Supports various languages with auto-detection or user-specified settings.
- **Speaker Separation**: The per-file "Separate speakers" upload option asks the Azure Speech engine (fast transcription, a chosen language it covers) for diarization and returns `Speaker 1: ...` paragraphs, the same `Name: text` shape as Teams transcripts (`lib/utils/shared/transcription/speakerParagraphs.ts`). A recording with one speaker gets no labels. The option implies Azure Speech when the recording is sent and never changes the engine the user selected. A Teams recording import only suggests the option: it switches on when the user picks a covered language, so a recording sent as attached is transcribed as usual.
  - **When it runs**: `lib/services/transcription/speakerSeparationGate.ts` decides. It needs a chosen, covered language, a configured Speech endpoint, audio within 250 MB and 2 hours (the stricter limits of the REST reference), and a recording short enough to finish inside the file stage of the chat turn (`SPEAKER_SEPARATION_ASSUMED_SPEEDUP`, a conservative, unmeasured estimate). The request is cancelled if the stage times out.
  - **When it does not**: the recording is transcribed as plain text by the path it would have used anyway (Whisper, the chunked job, or Azure Speech if the user selected that engine), also when Azure Speech refuses or fails the separated request. The finished transcript carries a "Speakers not separated" caution worded by the recorded reason (`SpeakerSeparationUnavailableReason`); a running or failed chunked job does not show it.
  - **Labels**: the stored text always says `Speaker N` (what the model reads). `TranscriptViewer` shows, copies and downloads the label in the interface language (`transcript.speakerLabel`).
  - **Minutes**: transcription minutes reserved for a recording are released when nothing was transcribed (a failure, or a stage that timed out during a synchronous transcription).

#### High-Level Architecture

The transcription system is built on a factory pattern that routes requests based on file size and processing requirements:

1.  **Small Files (≤ 25MB)**: Processed synchronously using the **Whisper API**.
2.  **Large Files (> 25MB)**: Processed asynchronously using **Chunked Transcription** (splitting the file and processing chunks in parallel) or **Azure Batch Transcription** (legacy).

#### Key Components

- **Frontend**: `ChatInputVoiceCapture` for recording and `useTranscriptionPolling` for tracking async jobs.
- **API**: `/api/file/[id]/transcribe` for starting transcription and `/api/transcription/status/[jobId]` for status polling.
- **Services**: `WhisperTranscriptionService`, `ChunkedTranscriptionService`, and `BatchTranscriptionService`.
- **Infrastructure**: **FFmpeg** for audio extraction and splitting, and **Azure OpenAI/Whisper** for the actual transcription.
