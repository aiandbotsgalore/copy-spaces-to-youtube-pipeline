/// <reference lib="webworker" />

import {
  buildAiHitLookup,
  filterAndSortThreads,
  type LoganAiTag,
  type LoganBookmark,
  type LoganEpisodeMeta,
  type LoganFilterState,
  type LoganThread,
} from '../utils/loganMentions';

export type WorkerInMessage =
  | {
      type: 'SET_META';
      episodes: Record<string, LoganEpisodeMeta>;
      idAliases: Record<string, string>;
    }
  | {
      type: 'ADD_SHARD';
      shardKey: string;
      threads: LoganThread[];
    }
  | {
      type: 'SET_AI_TAGS';
      aiTags: Record<string, LoganAiTag>;
    }
  | {
      type: 'SET_BOOKMARKS';
      bookmarks: Record<string, LoganBookmark>;
    }
  | {
      type: 'QUERY';
      queryId: number;
      filters: LoganFilterState;
      activeShardKeys: string[];
    };

export type WorkerOutMessage = {
  type: 'RESULT';
  queryId: number;
  threadIds: string[];
  totalConversations: number;
  totalMentions: number;
  totalLoaded: number;
};

const shards = new Map<string, LoganThread[]>();
let episodes: Record<string, LoganEpisodeMeta> = {};
let idAliases: Record<string, string> = {};
let aiTags: Record<string, LoganAiTag> = {};
let aiHitLookup = new Map<string, LoganAiTag>();
let bookmarks: Record<string, LoganBookmark> = {};

self.onmessage = (event: MessageEvent<WorkerInMessage>) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  switch (msg.type) {
    case 'SET_META':
      episodes = msg.episodes || {};
      idAliases = msg.idAliases || {};
      break;
    case 'ADD_SHARD':
      shards.set(msg.shardKey, msg.threads || []);
      break;
    case 'SET_AI_TAGS':
      aiTags = msg.aiTags || {};
      aiHitLookup = buildAiHitLookup(aiTags);
      break;
    case 'SET_BOOKMARKS':
      bookmarks = msg.bookmarks || {};
      break;
    case 'QUERY': {
      const seen = new Set<string>();
      const combined: LoganThread[] = [];
      for (const key of msg.activeShardKeys) {
        const list = shards.get(key);
        if (!list) continue;
        for (const th of list) {
          if (seen.has(th.id)) continue;
          seen.add(th.id);
          combined.push(th);
        }
      }
      const res = filterAndSortThreads(
        combined,
        msg.filters,
        episodes,
        aiTags,
        aiHitLookup,
        bookmarks,
        idAliases
      );
      const out: WorkerOutMessage = {
        type: 'RESULT',
        queryId: msg.queryId,
        threadIds: res.threads.map(t => t.id),
        totalConversations: res.totalConversations,
        totalMentions: res.totalMentions,
        totalLoaded: combined.length,
      };
      self.postMessage(out);
      break;
    }
  }
};
