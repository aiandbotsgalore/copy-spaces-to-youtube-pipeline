import React from 'react';
import { AudioSlicerModal, SlicerTurnTarget } from '../AudioSlicerModal';
import { SpeakerRenameModal, RenameTarget } from './SpeakerRenameModal';
import { RenameScope } from './turnOverrides';
import { SavedSpeakersModal } from './SavedSpeakersModal';
import {
  SavedSpeaker,
  SpeakerTheme,
  DEFAULT_SAVED_SPEAKERS,
  SPEAKER_COLOR_MAP,
  DYNAMIC_COLOR_ORDER,
  getAutoSpeakerColor,
  getAutoSpeakerEmoji,
} from '../../utils/transcriptData';

export type QuickRenameTarget = RenameTarget;

export interface TranscriptModalsProps {
  quickRenameTarget: QuickRenameTarget | null;
  onCloseRenameModal: () => void;
  onApplyRename: (
    rawSpeaker: string,
    newName: string,
    color: string,
    emoji: string,
    addToSaved: boolean,
    profileId?: string,
    scope?: RenameScope,
    turnKey?: string,
  ) => void;
  onResetRename: (rawSpeaker: string, scope?: RenameScope, turnKey?: string) => void;
  savedSpeakers: SavedSpeaker[];
  suggestedHostSpeakers?: SavedSpeaker[];
  spaceHostHandle?: string;
  isCloudMode?: boolean;
  showSavedSpeakersModal: boolean;
  setShowSavedSpeakersModal: (open: boolean) => void;
  onDeletePermanentSpeaker: (idOrName: string) => void;
  onAddPermanentSpeaker: (speaker: SavedSpeaker) => void;
  getSpeakerTheme: (displayName: string, savedSpeakers?: SavedSpeaker[]) => SpeakerTheme;
  isSlicerOpen: boolean;
  setIsSlicerOpen: (open: boolean) => void;
  slicerTarget: SlicerTurnTarget | null;
}

export const TranscriptModals: React.FC<TranscriptModalsProps> = ({
  quickRenameTarget,
  onCloseRenameModal,
  onApplyRename,
  onResetRename,
  savedSpeakers,
  suggestedHostSpeakers,
  spaceHostHandle,
  isCloudMode,
  showSavedSpeakersModal,
  setShowSavedSpeakersModal,
  onDeletePermanentSpeaker,
  onAddPermanentSpeaker,
  getSpeakerTheme,
  isSlicerOpen,
  setIsSlicerOpen,
  slicerTarget,
}) => {
  return (
    <>
      {/* Quick Rename Single Speaker Modal */}
      <SpeakerRenameModal
        target={quickRenameTarget}
        onClose={onCloseRenameModal}
        onApply={onApplyRename}
        onReset={onResetRename}
        onOpenSavedModal={() => {
          onCloseRenameModal();
          setShowSavedSpeakersModal(true);
        }}
        savedSpeakers={savedSpeakers}
        suggestedHostSpeakers={suggestedHostSpeakers}
        spaceHostHandle={spaceHostHandle}
        isCloudMode={isCloudMode}
        defaultSavedSpeakers={DEFAULT_SAVED_SPEAKERS}
        speakerColorMap={SPEAKER_COLOR_MAP}
        dynamicColorOrder={DYNAMIC_COLOR_ORDER}
        getSpeakerTheme={getSpeakerTheme}
        getAutoSpeakerColor={getAutoSpeakerColor}
        getAutoSpeakerEmoji={getAutoSpeakerEmoji}
      />

      {/* Saved Speakers Modal */}
      <SavedSpeakersModal
        isOpen={showSavedSpeakersModal}
        onClose={() => setShowSavedSpeakersModal(false)}
        savedSpeakers={savedSpeakers}
        onDeleteSpeaker={onDeletePermanentSpeaker}
        onAddSpeaker={onAddPermanentSpeaker}
        getSpeakerTheme={getSpeakerTheme}
      />

      {/* Interactive In-Browser Audio Slicer Modal */}
      <AudioSlicerModal
        isOpen={isSlicerOpen}
        onClose={() => setIsSlicerOpen(false)}
        target={slicerTarget}
      />
    </>
  );
};
