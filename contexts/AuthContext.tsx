import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import {
  CloudFeeds,
  CloudUser,
  fetchCloudSession,
  logoutCloudSession,
} from '../utils/cloudApi';
import { isPublicDemoMode } from '../utils/demoMode';

const ADVANCED_GH_KEY = 'spacepipe:advanced:github:v1';

export type WorkspaceMode = 'cloud' | 'github' | 'demo';

interface AuthContextValue {
  cloudUser: CloudUser | null;
  cloudFeeds: CloudFeeds | null;
  cloudAuthConfigured: boolean;
  cloudSessionChecked: boolean;
  cloudAuthError: string;
  clearCloudAuthError: () => void;
  authModalOpen: boolean;
  openAuthModal: () => void;
  closeAuthModal: () => void;
  advancedGitHubEnabled: boolean;
  setAdvancedGitHubEnabled: (enabled: boolean) => void;
  refreshSession: () => Promise<void>;
  logoutCloud: () => Promise<void>;
  getWorkspaceMode: (hasGitHubCredentials: boolean) => WorkspaceMode;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [cloudUser, setCloudUser] = useState<CloudUser | null>(null);
  const [cloudFeeds, setCloudFeeds] = useState<CloudFeeds | null>(null);
  const [cloudAuthConfigured, setCloudAuthConfigured] = useState(false);
  const [cloudSessionChecked, setCloudSessionChecked] = useState(false);
  const [cloudAuthError, setCloudAuthError] = useState('');
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [advancedGitHubEnabled, setAdvancedGitHubEnabledState] = useState<boolean>(() => {
    try {
      return localStorage.getItem(ADVANCED_GH_KEY) === '1';
    } catch {
      return false;
    }
  });

  const setAdvancedGitHubEnabled = useCallback((enabled: boolean) => {
    setAdvancedGitHubEnabledState(enabled);
    try {
      if (enabled) localStorage.setItem(ADVANCED_GH_KEY, '1');
      else localStorage.removeItem(ADVANCED_GH_KEY);
    } catch {}
  }, []);

  const refreshSession = useCallback(async () => {
    if (!isPublicDemoMode()) {
      setCloudSessionChecked(true);
      setCloudAuthConfigured(false);
      setCloudUser(null);
      setCloudFeeds(null);
      return;
    }
    const session = await fetchCloudSession();
    setCloudAuthConfigured(Boolean(session.configured));
    if (session.authenticated && session.user) {
      setCloudUser(session.user);
      setCloudFeeds(session.feeds || null);
    } else {
      setCloudUser(null);
      setCloudFeeds(null);
    }
    setCloudSessionChecked(true);
  }, []);

  useEffect(() => {
    void refreshSession();
    try {
      const err = sessionStorage.getItem('spacepipe_cloud_auth_error');
      if (err) {
        setCloudAuthError(err);
        setAuthModalOpen(true);
        sessionStorage.removeItem('spacepipe_cloud_auth_error');
      }
    } catch {}
  }, [refreshSession]);

  const logoutCloud = useCallback(async () => {
    await logoutCloudSession();
    setCloudUser(null);
    setCloudFeeds(null);
  }, []);

  const getWorkspaceMode = useCallback(
    (hasGitHubCredentials: boolean): WorkspaceMode => {
      if (cloudUser) return 'cloud';
      if (hasGitHubCredentials && (!isPublicDemoMode() || advancedGitHubEnabled)) return 'github';
      return isPublicDemoMode() ? 'demo' : 'github';
    },
    [cloudUser, advancedGitHubEnabled]
  );

  return (
    <AuthContext.Provider
      value={{
        cloudUser,
        cloudFeeds,
        cloudAuthConfigured,
        cloudSessionChecked,
        cloudAuthError,
        clearCloudAuthError: () => setCloudAuthError(''),
        authModalOpen,
        openAuthModal: () => setAuthModalOpen(true),
        closeAuthModal: () => setAuthModalOpen(false),
        advancedGitHubEnabled,
        setAdvancedGitHubEnabled,
        refreshSession,
        logoutCloud,
        getWorkspaceMode,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useCloudAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useCloudAuth must be used inside AuthProvider');
  }
  return ctx;
}

export function useOptionalCloudAuth(): AuthContextValue | null {
  return useContext(AuthContext);
}
