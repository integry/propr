import RepoMediaPanel from './RepoMediaPanel';
import React, { useState, useCallback, useEffect } from 'react';
import { MessageSquareText, Sparkles, Book, ListTodo, Settings, Images } from 'lucide-react';
import RepoChatPanel, { ChatResponse, Message } from './RepoChatPanel';
import RepoImprovementsPanel, { ImprovementCategory, ReferenceRepo, SuggestionItem, GenerateSuggestionsResult } from './RepoImprovementsPanel';
import RepoBrowsePanel from './RepoBrowsePanel';
import RepoTodosPanel from './RepoTodosPanel';
import {
  chatWithRepository,
  ChatMessage,
  getChatMessages,
  saveChatMessages,
  deleteChatMessage,
  clearChatMessages,
  PersistedChatMessage
} from '../../api/repoChatApi';
import { getInstanceCatalog } from '../../api/proprApi';
import type { InstanceCatalogAgent } from '@propr/shared';
import { generateRepoImprovements } from '../../api/repoImprovementsApi';
import { loadIndexedRepositories } from '../TaskPlanner/setupWizardHooks';
import { useDemoMode } from '../../contexts/DemoModeContext';

type ActionTab = 'chat' | 'improve' | 'browse' | 'todos' | 'settings' | 'media';

interface TabButtonProps {
  label: string;
  icon: React.ReactNode;
  isActive: boolean;
  onClick: () => void;
}

const TabButton: React.FC<TabButtonProps> = ({ label, icon, isActive, onClick }) => (
  <button
    onClick={onClick}
    aria-pressed={isActive}
    className={`flex min-w-0 flex-auto flex-col items-center justify-center gap-1 whitespace-nowrap px-1 py-2.5 text-[11px] font-medium transition-colors border-b-2 focus-visible:outline-offset-[-2px] focus-visible:outline-teal-600 [@container(min-width:38rem)]:flex-none [@container(min-width:38rem)]:flex-row [@container(min-width:38rem)]:gap-1.5 [@container(min-width:38rem)]:px-3 [@container(min-width:38rem)]:text-sm [@container(max-width:19rem)]:basis-1/3
      ${isActive
        ? 'text-teal-700 border-b-teal-600'
        : 'text-slate-600 border-b-transparent hover:text-slate-900 hover:bg-slate-50'
      }`}
  >
    {icon}
    <span>{label}</span>
  </button>
);

export interface RepoActionContainerProps {
  selectedRepo: {
    id: string;
    name: string;
    alias?: string;
    baseBranch?: string;
    visualPreview?: { enabled: boolean };
  } | null;
  initialTab?: ActionTab;
  settingsContent?: React.ReactNode;
}

/** Indexed repositories are listed per branch; reference context is built per repository. */
function toReferenceRepos(repos: { full_name: string }[]): ReferenceRepo[] {
  const names = [...new Set(repos.map(repo => repo.full_name))].sort((a, b) => a.localeCompare(b));
  return names.map(name => ({ id: name, name }));
}

function availableTab(requestedTab: ActionTab, mediaEnabled: boolean): ActionTab {
  return requestedTab === 'media' && !mediaEnabled ? 'settings' : requestedTab;
}

const RepoActionContainer: React.FC<RepoActionContainerProps> = ({ selectedRepo, initialTab, settingsContent }) => {
  const [requestedTab, setActiveTab] = useState<ActionTab>(initialTab || 'settings');
  const mediaEnabled = selectedRepo?.visualPreview?.enabled === true;
  const activeTab = availableTab(requestedTab, mediaEnabled);
  const [chatMessages, setChatMessages] = useState<Message[]>([]);
  const [suggestions, setSuggestions] = useState<SuggestionItem[]>([]);
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);
  const [agents, setAgents] = useState<InstanceCatalogAgent[]>([]);
  const [referenceRepos, setReferenceRepos] = useState<ReferenceRepo[]>([]);
  const { isDemoMode } = useDemoMode();

  useEffect(() => {
    getInstanceCatalog()
      .then(catalog => setAgents(catalog.agents))
      .catch(error => console.error('Failed to load model catalog:', error));
  }, []);

  // Switch tab when initialTab changes (e.g. from navigation state)
  useEffect(() => {
    if (initialTab) setActiveTab(initialTab);
  }, [initialTab]);

  const selectedRepoId = selectedRepo?.id;
  const selectedRepoName = selectedRepo?.name;

  // Load persisted messages when repository changes
  useEffect(() => {
    if (!selectedRepoName) {
      setChatMessages([]);
      setSuggestions([]);
      return;
    }

    const loadMessages = async () => {
      setIsLoadingMessages(true);
      try {
        const messages = await getChatMessages(selectedRepoName);
        setChatMessages(messages as Message[]);
      } catch (error) {
        console.error('Failed to load chat messages:', error);
        setChatMessages([]);
      } finally {
        setIsLoadingMessages(false);
      }
    };

    loadMessages();
    setSuggestions([]);
  }, [selectedRepoId, selectedRepoName]);

  // Load indexed repositories (excluding the current one) as reference options
  useEffect(() => {
    setReferenceRepos([]);
    if (!selectedRepoName) return;
    let cancelled = false;
    loadIndexedRepositories(selectedRepoName)
      .then(repos => { if (!cancelled) setReferenceRepos(toReferenceRepos(repos)); })
      .catch(error => console.error('Failed to load indexed repositories:', error));
    return () => { cancelled = true; };
  }, [selectedRepoName]);

  // Build chat history for API from messages
  const chatHistory: ChatMessage[] = chatMessages.map((msg) => ({
    role: msg.role,
    content: msg.content
  }));

  const handleSendMessage = useCallback(async (message: string, model: string, contextLevel: number): Promise<ChatResponse> => {
    if (!selectedRepo) {
      throw new Error('No repository selected');
    }
    if (isDemoMode) {
      throw new Error('Demo mode is read-only. Repository chat is disabled.');
    }

    const branch = selectedRepo.baseBranch || 'HEAD';

    // Create user message
    const userMessage: Message = {
      id: `msg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      role: 'user',
      content: message,
      timestamp: Date.now()
    };

    // Add user message to local state
    setChatMessages((prev) => [...prev, userMessage]);

    try {
      const response = await chatWithRepository({
        repository: selectedRepo.name,
        branch,
        prompt: message,
        history: chatHistory,
        model,
        contextLevel
      });

      if (response.error) {
        throw new Error(response.error);
      }

      // Create assistant message
      const assistantMessage: Message = {
        id: `msg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        role: 'assistant',
        content: response.reply,
        timestamp: Date.now(),
        metadata: {
          estimatedDurationMs: response.estimatedDurationMs,
          actualDurationMs: response.actualDurationMs,
          isHistoricalEstimate: response.isHistoricalEstimate,
        }
      };

      // Add assistant message to local state
      setChatMessages((prev) => [...prev, assistantMessage]);

      // Persist both messages to backend
      try {
        await saveChatMessages(selectedRepo.name, [userMessage, assistantMessage] as PersistedChatMessage[]);
      } catch (persistError) {
        console.error('Failed to persist chat messages:', persistError);
      }

      // Return response with metadata for timing display
      return {
        reply: response.reply,
        metadata: assistantMessage.metadata
      };
    } catch (error) {
      // Try to persist the user message even on error
      try {
        await saveChatMessages(selectedRepo.name, [userMessage] as PersistedChatMessage[]);
      } catch (persistError) {
        console.error('Failed to persist user message:', persistError);
      }
      throw error;
    }
  }, [chatHistory, isDemoMode, selectedRepo]);

  // Handle deleting a single message
  const handleDeleteMessage = useCallback(async (messageId: string) => {
    if (!selectedRepo || isDemoMode) return;

    // Optimistically remove from local state
    setChatMessages((prev) => prev.filter((msg) => msg.id !== messageId));

    // Delete from backend
    try {
      await deleteChatMessage(messageId);
    } catch (error) {
      console.error('Failed to delete message:', error);
      // Could restore the message on error, but for simplicity we'll just log
    }
  }, [isDemoMode, selectedRepo]);

  // Handle clearing all messages
  const handleClearMessages = useCallback(async () => {
    if (!selectedRepo || isDemoMode) return;

    // Optimistically clear local state
    setChatMessages([]);

    // Clear from backend
    try {
      await clearChatMessages(selectedRepo.name);
    } catch (error) {
      console.error('Failed to clear messages:', error);
    }
  }, [isDemoMode, selectedRepo]);

  const handleToggleSuggestion = useCallback((index: number) => {
    setSuggestions((prev) =>
      prev.map((suggestion, i) =>
        i === index
          ? { ...suggestion, isSelected: !suggestion.isSelected }
          : suggestion
      )
    );
  }, []);

  if (!selectedRepo) {
    return (
      <div className="h-full flex items-center justify-center">
        <div className="text-center p-8">
          <div className="text-gray-300 mb-2">
            <svg className="w-12 h-12 mx-auto" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
            </svg>
          </div>
          <p className="text-sm text-slate-500">
            Select a repository to view details
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full min-w-0 flex flex-col bg-slate-50">
      {/* Size tabs against the resizable details pane, which can be phone-width even on desktop. */}
      <div className="flex shrink-0 items-stretch overflow-x-auto overflow-y-hidden border-b border-slate-200 bg-white scrollbar-thin [container-type:inline-size]">
        {/* Compact, content-sized mobile tabs keep every full label visible in one row.
            The 1px mobile end inset absorbs WebKit's sub-pixel flex rounding, which
            otherwise pushes the last tab up to 1/32px past the viewport edge. */}
        <div className="flex w-full min-w-0 items-stretch pr-px [@container(min-width:38rem)]:w-auto [@container(min-width:38rem)]:pr-0 [@container(max-width:19rem)]:flex-wrap">
          <TabButton
            label="Chat"
            icon={<MessageSquareText className="h-3 w-3" />}
            isActive={activeTab === 'chat'}
            onClick={() => setActiveTab('chat')}
          />
          <TabButton
            label="Improve"
            icon={<Sparkles className="h-3 w-3" />}
            isActive={activeTab === 'improve'}
            onClick={() => setActiveTab('improve')}
          />
          <TabButton
            label="Browse"
            icon={<Book className="h-3 w-3" />}
            isActive={activeTab === 'browse'}
            onClick={() => setActiveTab('browse')}
          />
          <TabButton
            label="To-Dos"
            icon={<ListTodo className="h-3 w-3" />}
            isActive={activeTab === 'todos'}
            onClick={() => setActiveTab('todos')}
          />
          {mediaEnabled && <TabButton label="Media" icon={<Images className="h-3 w-3" />} isActive={activeTab === 'media'} onClick={() => setActiveTab('media')} />}
          {settingsContent && (
            <TabButton
              label="Settings"
              icon={<Settings className="h-3 w-3" />}
              isActive={activeTab === 'settings'}
              onClick={() => setActiveTab('settings')}
            />
          )}
        </div>
      </div>

      {/* Tab Content */}
      <div className="flex-1 min-h-0 min-w-0">
        {activeTab === 'settings' && settingsContent}
        {activeTab === 'media' && <RepoMediaPanel key={selectedRepo.name} repository={selectedRepo.name} />}
        {activeTab === 'chat' && (
          <RepoChatPanel
            onSendMessage={handleSendMessage}
            messages={chatMessages}
            onDeleteMessage={handleDeleteMessage}
            onClearMessages={handleClearMessages}
            repositoryName={selectedRepo.alias || selectedRepo.name}
            disabled={isLoadingMessages || isDemoMode}
            placeholder={isDemoMode ? 'Demo mode is read-only' : undefined}
            agents={agents}
          />
        )}
        {activeTab === 'improve' && (
          <RepoImprovementsPanel
            repositoryName={selectedRepo.alias || selectedRepo.name}
            repositoryId={selectedRepo.name}
            suggestions={suggestions}
            onToggleSuggestion={handleToggleSuggestion}
            agents={agents}
            availableRepos={referenceRepos}
            onGenerateSuggestions={async (params: {
              categories: ImprovementCategory[];
              customPrompt: string;
              referenceRepoId: string | null;
              model: string;
              contextLevel: number;
            }): Promise<GenerateSuggestionsResult | void> => {
              if (isDemoMode) {
                throw new Error('Demo mode is read-only. Repository improvements are disabled.');
              }
              const branch = selectedRepo.baseBranch || 'HEAD';
              const response = await generateRepoImprovements({
                repository: selectedRepo.name,
                branch,
                categories: params.categories,
                customPrompt: params.customPrompt || undefined,
                referenceRepoId: params.referenceRepoId,
                model: params.model,
                contextLevel: params.contextLevel,
              });

              if (response.error) {
                throw new Error(response.error);
              }

              // Transform API suggestions into SuggestionItems with selection state
              if (response.suggestions) {
                const suggestionItems: SuggestionItem[] = response.suggestions.map(
                  (suggestion) => ({
                    title: suggestion.title,
                    description: suggestion.description,
                    isSelected: false,
                  })
                );
                setSuggestions(suggestionItems);

                // Return result with timing metadata
                return {
                  suggestions: suggestionItems,
                  timing: {
                    estimatedDurationMs: response.estimatedDurationMs,
                    actualDurationMs: response.actualDurationMs,
                    isHistoricalEstimate: response.isHistoricalEstimate,
                  }
                };
              }
            }}
            disabled={isDemoMode}
          />
        )}
        {activeTab === 'browse' && (() => {
          const [owner, repo] = selectedRepo.name.split('/');
          return <RepoBrowsePanel owner={owner} repo={repo} branch={selectedRepo.baseBranch} />;
        })()}
        {activeTab === 'todos' && (
          <RepoTodosPanel
            repositoryName={selectedRepo.name}
            repositoryId={selectedRepo.name}
            disabled={isDemoMode}
          />
        )}
      </div>
    </div>
  );
};

export default RepoActionContainer;
