import {
  IconArrowDown,
  IconRepeat,
  IconSearch,
  IconVolume,
  IconWorld,
} from '@tabler/icons-react';
import { useFlags } from 'launchdarkly-react-client-sdk';
import {
  Dispatch,
  KeyboardEvent,
  MutableRefObject,
  SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useDropzone } from 'react-dropzone';

import { useTranslations } from 'next-intl';

import { useChat } from '@/client/hooks/chat/useChat';
import { useMessageSender } from '@/client/hooks/chat/useMessageSender';
import { useConversations } from '@/client/hooks/conversation/useConversations';
import { useSettings } from '@/client/hooks/settings/useSettings';
import { useTones } from '@/client/hooks/settings/useTones';
import { useBudgetGate } from '@/client/hooks/settings/useUsageBudgets';
import { useTranscriptionPolling } from '@/client/hooks/transcription/useTranscriptionPolling';
import { usePromptSelection } from '@/client/hooks/ui/usePromptSelection';

import { FILE_SIZE_LIMITS } from '@/lib/utils/app/const';
import { isMobileDevice } from '@/lib/utils/client/device/detection';
import { getExtractionMaterialState } from '@/lib/utils/shared/chat/extractionMaterial';
import { replacePromptTrigger } from '@/lib/utils/shared/chat/promptMatching';
import {
  shouldPreventSubmission,
  validateMessageSubmission,
} from '@/lib/utils/shared/chat/validation';
import { replaceVariablesWithMap } from '@/lib/utils/shared/chat/variables';

import { AgentType } from '@/types/agent';
import {
  ChatInputSubmitTypes,
  FileFieldValue,
  FileMessageContent,
  FilePreview,
  ImageFieldValue,
  ImageMessageContent,
  Message,
  MessageType,
  TextMessageContent,
} from '@/types/chat';
import { InterpreterMode } from '@/types/interpreterMode';
import { Prompt } from '@/types/prompt';
import { SearchMode } from '@/types/searchMode';

import { AgentChip } from '@/components/Chat/ChatInput/AgentChip';
import { ArtifactContextBar } from '@/components/Chat/ChatInput/ArtifactContextBar';
import ChatFileUploadPreviews from '@/components/Chat/ChatInput/ChatFileUploadPreviews';
import ChatInputFile from '@/components/Chat/ChatInput/ChatInputFile';
import ChatInputImageCapture, {
  ChatInputImageCaptureRef,
} from '@/components/Chat/ChatInput/ChatInputImageCapture';
import { ConnectorActivityBadge } from '@/components/Chat/ChatInput/ConnectorActivityBadge';
import { ConnectorPinTray } from '@/components/Chat/ChatInput/ConnectorPinTray';
import { ExtractionTray } from '@/components/Chat/ChatInput/ExtractionTray';
import { InputControlsBar } from '@/components/Chat/ChatInput/InputControlsBar';
import { InterpreterModeBadge } from '@/components/Chat/ChatInput/InterpreterModeBadge';
import { M365DigestLauncherModal } from '@/components/Chat/ChatInput/M365DigestLauncherModal';
import { M365OffHint } from '@/components/Chat/ChatInput/M365OffHint';
import { M365PlaybookChips } from '@/components/Chat/ChatInput/M365PlaybookChips';
import { MessageTextarea } from '@/components/Chat/ChatInput/MessageTextarea';
import { SearchModeBadge } from '@/components/Chat/ChatInput/SearchModeBadge';
import { SkillBadges } from '@/components/Chat/ChatInput/SkillBadges';
import { ToneBadge } from '@/components/Chat/ChatInput/ToneBadge';
import { M365AgentAccessBanner } from '@/components/Chat/M365AgentAccessBanner';
import { QueuedMessagesTray } from '@/components/Chat/QueuedMessagesTray';

import { PromptList, promptOptionId } from './ChatInput/PromptList';
import { VariableModal } from './ChatInput/VariableModal';
import { EmissionsChip } from './EmissionsChip';
import { TranscriptionProgressIndicator } from './TranscriptionProgressIndicator';

import { useArtifactStore } from '@/client/stores/artifactStore';
import { useChatInputStore } from '@/client/stores/chatInputStore';
import { useChatStore } from '@/client/stores/chatStore';
import { UI_CONSTANTS } from '@/lib/constants/ui';

/** Id of the prompt list the message box drives (aria-controls). */
const PROMPT_LIST_ID = 'chat-prompt-list';

interface Props {
  onSend: (message: Message, searchMode?: SearchMode) => void;
  onRegenerate: () => void;
  onScrollDownClick: () => void;
  stopConversationRef: MutableRefObject<boolean>;
  textareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  showScrollDownButton: boolean;
  showDisclaimer?: boolean;
  onTranscriptionStatusChange?: (status: string | null) => void;
}

export const ChatInput = ({
  onSend,
  onRegenerate,
  onScrollDownClick,
  stopConversationRef,
  textareaRef,
  showScrollDownButton,
  showDisclaimer = true,
  onTranscriptionStatusChange,
}: Props) => {
  const t = useTranslations();

  // Enable transcription status polling for batch jobs (>25MB files)
  useTranscriptionPolling();

  // Zustand hooks
  const { selectedConversation, folders } = useConversations();
  const { isStreaming, requestStop } = useChat();
  const { prompts, defaultInterpreterMode } = useSettings();
  const hasPrompts = prompts.length > 0;
  const { tones } = useTones();
  const { isArtifactOpen, fileName, language, closeArtifact } =
    useArtifactStore();

  // Pending conversation transcription (for large files >25MB)
  const pendingConversationTranscription = useChatStore(
    (state) => state.pendingConversationTranscription,
  );
  const isTranscriptionLocked = pendingConversationTranscription !== null;

  // Chat input store
  const textFieldValue = useChatInputStore((state) => state.textFieldValue);
  const setTextFieldValue = useChatInputStore(
    (state) => state.setTextFieldValue,
  );
  const placeholderText = useChatInputStore((state) => state.placeholderText);
  const setPlaceholderText = useChatInputStore(
    (state) => state.setPlaceholderText,
  );
  const isTyping = useChatInputStore((state) => state.isTyping);
  const setIsTyping = useChatInputStore((state) => state.setIsTyping);
  const isMultiline = useChatInputStore((state) => state.isMultiline);
  const setIsMultiline = useChatInputStore((state) => state.setIsMultiline);
  const isFocused = useChatInputStore((state) => state.isFocused);
  const setIsFocused = useChatInputStore((state) => state.setIsFocused);
  const textareaScrollHeight = useChatInputStore(
    (state) => state.textareaScrollHeight,
  );
  const setTextareaScrollHeight = useChatInputStore(
    (state) => state.setTextareaScrollHeight,
  );
  const transcriptionStatus = useChatInputStore(
    (state) => state.transcriptionStatus,
  );
  const setTranscriptionStatus = useChatInputStore(
    (state) => state.setTranscriptionStatus,
  );
  const isTranscribing = useChatInputStore((state) => state.isTranscribing);
  const setIsTranscribing = useChatInputStore(
    (state) => state.setIsTranscribing,
  );
  const searchMode = useChatInputStore((state) => state.searchMode);
  const setSearchMode = useChatInputStore((state) => state.setSearchMode);
  const interpreterMode = useChatInputStore((state) => state.interpreterMode);
  const setInterpreterMode = useChatInputStore(
    (state) => state.setInterpreterMode,
  );
  const extractionMode = useChatInputStore((state) => state.extractionMode);
  const connectorPinTrayOpen = useChatInputStore(
    (state) => state.connectorPinTrayOpen,
  );
  // Structured-data extraction is gated by a LaunchDarkly flag (fail-open).
  // Off in prod until go-ahead; when disabled the tray never renders.
  // See docs/LAUNCHDARKLY_FLAGS.md.
  const { structuredDataExtraction } = useFlags();
  const isExtractionEnabled = structuredDataExtraction !== false;
  const selectedToneId = useChatInputStore((state) => state.selectedToneId);
  const setSelectedToneId = useChatInputStore(
    (state) => state.setSelectedToneId,
  );
  const clearInput = useChatInputStore((state) => state.clearInput);
  const filePreviews = useChatInputStore((state) => state.filePreviews);
  const setFilePreviews = useChatInputStore((state) => state.setFilePreviews);
  const fileFieldValue = useChatInputStore((state) => state.fileFieldValue);
  const setFileFieldValue = useChatInputStore(
    (state) => state.setFileFieldValue,
  );
  const imageFieldValue = useChatInputStore((state) => state.imageFieldValue);
  const setImageFieldValue = useChatInputStore(
    (state) => state.setImageFieldValue,
  );
  const uploadProgress = useChatInputStore((state) => state.uploadProgress);
  const setUploadProgress = useChatInputStore(
    (state) => state.setUploadProgress,
  );
  const submitType = useChatInputStore((state) => state.submitType);
  const setSubmitType = useChatInputStore((state) => state.setSubmitType);
  const handleFileUpload = useChatInputStore((state) => state.handleFileUpload);
  const usedPromptId = useChatInputStore((state) => state.usedPromptId);
  const setUsedPromptId = useChatInputStore((state) => state.setUsedPromptId);
  const usedPromptVariables = useChatInputStore(
    (state) => state.usedPromptVariables,
  );
  const setUsedPromptVariables = useChatInputStore(
    (state) => state.setUsedPromptVariables,
  );
  const resetForNewConversation = useChatInputStore(
    (state) => state.resetForNewConversation,
  );

  // Message sending logic
  const { handleSend: handleMessageSend } = useMessageSender({
    textFieldValue,
    submitType,
    imageFieldValue,
    fileFieldValue,
    filePreviews,
    uploadProgress,
    selectedToneId,
    usedPromptId,
    usedPromptVariables,
    searchMode,
    onSend,
    onClearInput: clearInput,
    setSubmitType,
    setImageFieldValue,
    setFileFieldValue,
    setFilePreviews,
    setUsedPromptId,
    setUsedPromptVariables,
  });

  const budgetGate = useBudgetGate();

  const [isModalVisible, setIsModalVisible] = useState<boolean>(false);
  const [selectedPromptForModal, setSelectedPromptForModal] =
    useState<Prompt | null>(null);

  const cameraRef = useRef<ChatInputImageCaptureRef>(null);

  // Reset input when conversation changes. The interpreter default falls
  // back to the SETTINGS default when the conversation has no override —
  // this is what makes code interpreter "default enabled" for new chats.
  useEffect(() => {
    resetForNewConversation(
      selectedConversation?.defaultSearchMode,
      selectedConversation?.defaultInterpreterMode ?? defaultInterpreterMode,
    );
  }, [
    selectedConversation?.id,
    selectedConversation?.defaultSearchMode,
    selectedConversation?.defaultInterpreterMode,
    defaultInterpreterMode,
    resetForNewConversation,
  ]);

  const {
    setShowPromptList,
    isPromptListVisible,
    activePromptIndex,
    setActivePromptIndex,
    filteredPrompts,
    promptListRef,
    handleKeyDownPromptList,
    selectPromptAt,
    updatePromptListVisibilityCallback,
  } = usePromptSelection({
    prompts,
    folders,
    onPromptSelect: (prompt, _parsedVariables, hasVariables) => {
      if (hasVariables) {
        setSelectedPromptForModal(prompt);
        setIsModalVisible(true);
        return;
      }
      // A prompt with nothing to fill goes straight into the message, and
      // the message is marked as sent with it, like one with variables.
      setTextFieldValue((typed) =>
        replacePromptTrigger(typed ?? '', prompt.content),
      );
      setUsedPromptId(prompt.id);
      setUsedPromptVariables(null);
      setShowPromptList(false);
      textareaRef?.current?.focus();
    },
    onResetInputState: () => {
      if (submitType !== 'TEXT') {
        setSubmitType('TEXT');
      }
      if (filePreviews.length > 0) {
        setFilePreviews([]);
      }
    },
  });

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value: string = e.target.value;
    const maxLength: number | undefined =
      selectedConversation?.model?.maxLength;

    if (maxLength && value.length > maxLength) {
      alert(
        t('chat.messageLimitExceeded', {
          maxLength,
          valueLength: value.length,
        }),
      );
      return;
    }

    setTextFieldValue(value);
    updatePromptListVisibilityCallback(value);
    // An emptied message box no longer holds the prompt that was put in it.
    if (usedPromptId && !value.trim()) {
      setUsedPromptId(null);
      setUsedPromptVariables(null);
    }
  };

  /**
   * Sends the composer's message, unless a personal budget holds it for
   * confirmation or refuses it (useBudgetGate).
   *
   * @returns true when the message was sent now.
   */
  const handleSend = (): boolean => {
    // While streaming the message is QUEUED (useChatActions.handleSend) and
    // sent when the response finishes — no more waiting on the composer.
    if (!budgetGate.guard(handleMessageSend)) return false;

    if (
      window.innerWidth < UI_CONSTANTS.BREAKPOINTS.MOBILE &&
      textareaRef?.current
    ) {
      textareaRef.current.blur();
    }
    return true;
  };

  const handleStopConversation = () => {
    stopConversationRef.current = true;
    requestStop();
  };

  const isMobile = isMobileDevice;

  const handleKeyDownInput = (
    key: string,
    event: KeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if (
      key === 'Enter' &&
      !isTyping &&
      !isMobile() &&
      !event.shiftKey &&
      !event.ctrlKey
    ) {
      event.preventDefault();
      // A held or refused send keeps the draft exactly as it is, attachments
      // included, so the reset below must not run for it.
      if (!handleSend()) return;
      if (submitType !== 'TEXT') {
        setSubmitType('TEXT');
      }
      if (filePreviews.length > 0) {
        setFilePreviews([]);
      }
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Keys go to the prompt list only while it shows something; a "/" with
    // no matching prompt leaves Enter to send the message.
    if (isPromptListVisible) {
      handleKeyDownPromptList(e);
    } else {
      handleKeyDownInput(e.key, e);
    }
  };

  const handleSubmit = (
    updatedVariables: string[],
    variableMap: { [key: string]: string },
  ) => {
    if (!selectedPromptForModal) return;

    // Use variableMap for cleaner replacement with default value support
    const contentWithVariables = replaceVariablesWithMap(
      selectedPromptForModal.content,
      variableMap,
    );

    // Replace the /prompt text in the input with the filled-in content
    setTextFieldValue(
      replacePromptTrigger(textFieldValue ?? '', contentWithVariables),
    );

    // Track which prompt was used and the variable values
    setUsedPromptId(selectedPromptForModal.id);
    setUsedPromptVariables(variableMap);

    setFilePreviews([]);
    setSelectedPromptForModal(null);

    if (textareaRef?.current) {
      textareaRef.current.focus();
    }
  };

  useEffect(() => {
    const textarea = textareaRef?.current;
    if (!textarea) return;

    // Batch layout read/write in a single rAF to avoid layout thrashing
    const rafId = requestAnimationFrame(() => {
      // Write: reset height to measure natural scrollHeight
      textarea.style.height = 'inherit';
      // Read: measure once
      const scrollHeight = textarea.scrollHeight;
      // Write: apply measured values
      textarea.style.height = `${scrollHeight}px`;
      textarea.style.overflow =
        scrollHeight > UI_CONSTANTS.TEXTAREA.MAX_HEIGHT ? 'auto' : 'hidden';

      setTextareaScrollHeight(scrollHeight);
      setIsMultiline(scrollHeight > UI_CONSTANTS.TEXTAREA.MULTILINE_THRESHOLD);
    });

    return () => cancelAnimationFrame(rafId);
  }, [
    textFieldValue,
    searchMode,
    selectedToneId,
    textareaRef,
    setTextareaScrollHeight,
    setIsMultiline,
  ]);

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (
        promptListRef.current &&
        !promptListRef.current.contains(e.target as Node)
      ) {
        setShowPromptList(false);
      }
    };

    window.addEventListener('click', handleOutsideClick);

    return () => {
      window.removeEventListener('click', handleOutsideClick);
    };
    // Refs and setState functions are stable and don't need to be dependencies
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setTimeout(() => {
      // Someone with saved prompts is told how to reach them.
      setPlaceholderText(
        hasPrompts
          ? t('Type a message or type "/" to select a prompt_ellipsis')
          : t('Ask Anything'),
      );
    }, 0);
  }, [t, setPlaceholderText, hasPrompts]);

  // Notify parent when transcription status changes
  useEffect(() => {
    onTranscriptionStatusChange?.(transcriptionStatus);
  }, [transcriptionStatus, onTranscriptionStatusChange]);

  // Clear file attachments when switching conversations
  useEffect(() => {
    setTimeout(() => {
      setFilePreviews([]);
      setFileFieldValue(null);
      setImageFieldValue(null);
      setUploadProgress({});
      setSubmitType('TEXT');
    }, 0);
    // setState functions are stable and don't need to be dependencies
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedConversation?.id]);

  // File upload handler
  const handleFiles = (files: FileList | File[]) => {
    const filesArray = Array.from(files);

    if (filesArray.length > 0) {
      handleFileUpload(filesArray);
    }
  };

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop: handleFiles,
    accept: {
      'image/*': ['.png', '.jpg', '.jpeg', '.gif', '.webp'],
      'application/pdf': ['.pdf'],
      'application/msword': ['.doc'],
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
        ['.docx'],
      'application/vnd.ms-excel': ['.xls'],
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': [
        '.xlsx',
      ],
      'application/vnd.ms-powerpoint': ['.ppt'],
      'application/vnd.openxmlformats-officedocument.presentationml.presentation':
        ['.pptx'],
      'text/plain': ['.txt'],
      'text/markdown': ['.md'],
    },
    maxSize: FILE_SIZE_LIMITS.FILE_MAX_BYTES,
    // No `maxFiles`: react-dropzone rejects an over-limit drop silently.
    // onFileUpload checks the per-message limits (including files already
    // attached) and explains any refusal.
    noClick: true, // Don't trigger file picker on click
    noKeyboard: true, // Don't trigger on keyboard
  });

  const preventSubmission = (): boolean => {
    if (isTranscriptionLocked) return true;
    // Stopped: the budget's "stop" stage is reached. Holding: a send is
    // waiting on the "ask first" confirmation, and the draft it captured
    // must not change underneath it.
    if (budgetGate.isStopped || budgetGate.isHolding) return true;
    if (
      shouldPreventSubmission(
        isTranscribing,
        isStreaming,
        filePreviews,
        uploadProgress,
      )
    ) {
      return true;
    }
    // Extraction mode requires material — text, a composer file, or an
    // active file from a prior turn. Block send until at least one is
    // available; the tray surfaces the warning above the textarea.
    if (extractionMode) {
      const material = getExtractionMaterialState({
        textFieldValue,
        filePreviewCount: filePreviews.length,
        activeFileCount: selectedConversation?.activeFiles?.length ?? 0,
      });
      if (!material.hasAny) return true;
    }
    return false;
  };

  const inputPlaceholder = budgetGate.isStopped
    ? t('usageBudgets.composerPaused')
    : isTranscribing
      ? t('transcribingChatPlaceholder')
      : searchMode === SearchMode.ALWAYS
        ? 'Search the web'
        : placeholderText;

  // Any forced-mode/tone badge expands the composer into its two-row
  // layout: taller container, textarea padded above, badges on their own
  // row below (same treatment for search, code execution, and tone).
  const hasBadgeRow =
    searchMode === SearchMode.ALWAYS ||
    interpreterMode === InterpreterMode.ALWAYS ||
    !!selectedToneId;

  return (
    <div
      {...getRootProps()}
      className={`bg-white dark:bg-surface-dark transition-colors ${isDragActive ? 'bg-blue-50 dark:bg-blue-900/30 border-t border-blue-300 dark:border-blue-700' : ''}`}
    >
      <input {...getInputProps()} />
      {isDragActive && (
        <div className="absolute inset-0 flex items-center justify-center bg-blue-50/70 dark:bg-blue-900/30 backdrop-blur-sm z-10 pointer-events-none">
          <div className="bg-white dark:bg-gray-800 p-6 rounded-lg shadow-lg text-center">
            <div className="text-blue-500 mb-2">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="mx-auto h-12 w-12"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M9 19l3 3m0 0l3-3m-3 3V10"
                />
              </svg>
            </div>
          </div>
        </div>
      )}

      <div className="sticky bottom-0 bg-white dark:bg-surface-dark">
        {selectedConversation && (
          <QueuedMessagesTray conversationId={selectedConversation.id} />
        )}
        {filePreviews.length > 0 && (
          <div className="max-h-52 overflow-y-auto">
            <ChatFileUploadPreviews
              filePreviews={filePreviews}
              setFilePreviews={setFilePreviews}
              setSubmitType={setSubmitType}
              uploadProgress={uploadProgress}
            />
          </div>
        )}

        {/* Transcription Progress Indicator - Shows when large file transcription is pending */}
        {pendingConversationTranscription && (
          <div className="px-4 py-2">
            <TranscriptionProgressIndicator
              startedAt={pendingConversationTranscription.startedAt}
              filename={pendingConversationTranscription.filename}
              progress={pendingConversationTranscription.progress}
            />
          </div>
        )}

        {/* Artifact Context Bar - Shows when code editor is open */}
        {isArtifactOpen && (
          <ArtifactContextBar
            fileName={fileName}
            language={language}
            onClose={closeArtifact}
          />
        )}

        {/* Structured Extraction Tray — recipe chip row above the composer */}
        {isExtractionEnabled && extractionMode && <ExtractionTray />}

        {/* Connector focus tray — pinned when the conversation carries a
            pin, or open in picking state from the + menu */}
        {(selectedConversation?.pinnedMcpServerId || connectorPinTrayOpen) && (
          <ConnectorPinTray />
        )}
        {/* M365 agent source-access preflight (renders only when an M365
            file-backed agent is selected AND some sources are denied) */}
        <M365AgentAccessBanner botId={selectedConversation?.bot} />

        {/* Playbook suggestions — self-gating (flag, user toggle and each
            playbook's precondition are all checked inside). */}
        <M365PlaybookChips />
        <M365DigestLauncherModal />

        <div className="items-center pt-4">
          <div className="flex justify-center items-center gap-2 px-2 md:px-4">
            <ChatInputImageCapture
              ref={cameraRef}
              setSubmitType={setSubmitType}
              prompt={textFieldValue}
              setFilePreviews={setFilePreviews}
              setFileFieldValue={setFileFieldValue}
              setImageFieldValue={setImageFieldValue}
              setUploadProgress={setUploadProgress}
              visible={false}
              hasCameraSupport={true}
            />

            {/* min-w-0: flex-grow alone still leaves min-width:auto, so this
                column could not shrink below the textarea's intrinsic width
                plus its pe-24 gutter — the root of the horizontal overflow on
                narrow viewports. */}
            <div className="relative mx-auto w-full min-w-0 max-w-3xl flex-grow px-2 sm:px-4">
              <div
                className={`relative flex w-full flex-col rounded-full border border-gray-300 bg-white dark:border-0 dark:bg-surface-dark-input dark:text-white focus-within:outline-none focus-within:ring-0 z-0 ${hasBadgeRow ? 'min-h-[80px] !rounded-3xl' : ''} ${isMultiline && !hasBadgeRow ? '!rounded-2xl' : ''}`}
              >
                <MessageTextarea
                  textareaRef={textareaRef}
                  value={textFieldValue}
                  placeholder={inputPlaceholder}
                  disabled={preventSubmission()}
                  hasBadgeRow={hasBadgeRow}
                  textareaScrollHeight={textareaScrollHeight}
                  onChange={handleChange}
                  onKeyDown={handleKeyDown}
                  onFocus={() => setIsFocused(true)}
                  onBlur={() => setIsFocused(false)}
                  onCompositionStart={() => setIsTyping(true)}
                  onCompositionEnd={() => setIsTyping(false)}
                  promptList={
                    isPromptListVisible
                      ? {
                          id: PROMPT_LIST_ID,
                          activeOptionId: promptOptionId(
                            PROMPT_LIST_ID,
                            activePromptIndex,
                          ),
                        }
                      : null
                  }
                />

                {/* Bottom row with badges and controls */}
                <div
                  className={`absolute start-2 flex items-center gap-2 z-[10001] transition-all duration-200 ${
                    hasBadgeRow || isMultiline
                      ? 'bottom-2'
                      : 'top-1/2 transform -translate-y-1/2'
                  }`}
                >
                  {/* Note: ChatDropdown is now part of InputControlsBar - kept here for consistency */}
                </div>

                <InputControlsBar
                  onCameraClick={() => {
                    cameraRef.current?.triggerCamera();
                  }}
                  showDisclaimer={showDisclaimer}
                  tones={tones}
                  isStreaming={isStreaming}
                  handleStopConversation={handleStopConversation}
                  preventSubmission={preventSubmission}
                  handleSend={handleSend}
                />

                {/* Badges displayed after dropdown */}
                <div
                  className={`absolute start-14 flex items-center gap-2 z-[10000] transition-all duration-200 ${
                    hasBadgeRow || isMultiline
                      ? 'bottom-2'
                      : 'top-1/2 transform -translate-y-1/2'
                  }`}
                >
                  {searchMode === SearchMode.ALWAYS && (
                    <SearchModeBadge
                      onRemove={() =>
                        setSearchMode(
                          selectedConversation?.defaultSearchMode ??
                            SearchMode.OFF,
                        )
                      }
                    />
                  )}

                  {interpreterMode === InterpreterMode.ALWAYS && (
                    <InterpreterModeBadge
                      onRemove={() =>
                        setInterpreterMode(
                          selectedConversation?.defaultInterpreterMode ??
                            defaultInterpreterMode,
                        )
                      }
                    />
                  )}

                  {selectedToneId && (
                    <ToneBadge
                      toneId={selectedToneId}
                      tones={tones}
                      onRemove={() => setSelectedToneId(null)}
                    />
                  )}
                </div>

                <div
                  /* bottom-full sits above the pill whichever height variant
                     is active, replacing the bottom-20/md:bottom-16 pair that
                     existed only to clear the tall (search/tone) pill — and
                     that gave mobile the *larger* offset despite having less
                     room, floating it over message text. */
                  className={`absolute bottom-full mb-2 left-1/2 -translate-x-1/2 z-[9999] transition-all duration-200 ease-in-out ${
                    showScrollDownButton && !isFocused
                      ? 'opacity-100 scale-100 pointer-events-auto'
                      : 'opacity-0 scale-90 pointer-events-none'
                  }`}
                >
                  <button
                    className="flex h-9 w-9 items-center justify-center rounded-full bg-gray-300 text-gray-800 shadow-md hover:shadow-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 dark:bg-gray-700 dark:text-gray-200 dark:focus:ring-offset-gray-900 transition-shadow"
                    onClick={(e) => {
                      onScrollDownClick();
                      e.currentTarget.blur(); // Remove focus after click
                    }}
                    aria-label={t('chat.scrollToBottom')}
                  >
                    <IconArrowDown size={18} />
                  </button>
                </div>

                {/* Conversation emissions estimate — right-aligned sibling of
                    the (bottom-center) scroll button, anchored to the chat
                    column so split view is respected. */}
                <div className="absolute bottom-full mb-2 end-2 z-[9999]">
                  <EmissionsChip conversation={selectedConversation} />
                </div>

                {/* Capability bubbles (skills, attached agent, active
                    connectors) — one row of small icon bubbles, labels on
                    hover/focus, left-aligned mirror of the emissions chip,
                    ABOVE the pill: inside it the badges overlapped the
                    placeholder text. Anchored to the pill container, so they
                    follow the input in the empty-chat (centered) layout too.
                    Each renders nothing when inactive, so the default
                    conversation adds zero chrome. */}
                <div className="absolute bottom-full mb-2 start-2 z-[9999] flex items-center gap-1.5">
                  <SkillBadges />
                  <AgentChip />
                  <ConnectorActivityBadge />
                  <M365OffHint />
                </div>

                {/* Above the message box and over the bubbles that sit on
                    top of it (z-[9999]): the list is what the keys drive. */}
                {isPromptListVisible && (
                  <div className="absolute inset-x-0 bottom-full z-[10002] mb-2">
                    <PromptList
                      id={PROMPT_LIST_ID}
                      activePromptIndex={activePromptIndex}
                      prompts={filteredPrompts}
                      onSelect={selectPromptAt}
                      onMouseOver={setActivePromptIndex}
                      promptListRef={promptListRef}
                      folders={folders}
                    />
                  </div>
                )}
              </div>
            </div>

            {isModalVisible && selectedPromptForModal && (
              <VariableModal
                prompt={selectedPromptForModal}
                onSubmit={handleSubmit}
                onClose={() => {
                  setIsModalVisible(false);
                  setSelectedPromptForModal(null);
                }}
              />
            )}
          </div>
        </div>
      </div>
      {showDisclaimer && (
        <div className="px-3 pt-1 pb-3 text-center items-center text-[12px] text-black/50 dark:text-white/60 md:px-4 md:pt-1 md:pb-3">
          {t('chatDisclaimer')}
        </div>
      )}
    </div>
  );
};
