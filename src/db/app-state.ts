import { supabase } from './client.js';

// Small pieces of bot state (pinned dashboard message ids, which budget
// alerts were already sent) kept as JSON in the existing key/value `settings`
// table, like the month -> sheet mapping -- no schema migration needed.

export async function getState<T>(key: string): Promise<T | null> {
  const { data, error } = await supabase
    .from('settings')
    .select('value')
    .eq('key', key)
    .maybeSingle<{ value: string }>();

  if (error) {
    throw error;
  }
  if (!data) {
    return null;
  }

  try {
    return JSON.parse(data.value) as T;
  } catch {
    return null;
  }
}

export async function setState(key: string, value: unknown): Promise<void> {
  const { error } = await supabase
    .from('settings')
    .upsert({ key, value: JSON.stringify(value) }, { onConflict: 'key' });

  if (error) {
    throw error;
  }
}
