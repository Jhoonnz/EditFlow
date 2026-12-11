import type { ClientBillingSetting, TaskContentType } from '../features/workspace/types';

export function contentTypeLabel(type: TaskContentType) {
  return type === 'short' ? 'Short' : 'Vídeo';
}

export function formatContentCount(count: number, type: TaskContentType) {
  if (type === 'short') return `${count} ${count === 1 ? 'short' : 'shorts'}`;
  return `${count} ${count === 1 ? 'vídeo' : 'vídeos'}`;
}

/** "4 vídeos e 4 shorts", or "5 vídeos" when the bundle has no shorts. */
export function describeBundleItems(videos: number, shorts: number) {
  return shorts > 0
    ? `${formatContentCount(videos, 'video')} e ${formatContentCount(shorts, 'short')}`
    : formatContentCount(videos, 'video');
}

/** Whether a finished short generates an earning for this client. Mirrors client_earning_terms in the database. */
export function isShortBillable(setting: Pick<ClientBillingSetting, 'pricing_model' | 'bundle_short_count' | 'short_amount'>) {
  return (setting.pricing_model === 'bundle' && setting.bundle_short_count > 0) || setting.short_amount !== null;
}

/** Short price shown in the client summary, when shorts are charged on their own. */
export function standaloneShortAmount(setting: Pick<ClientBillingSetting, 'pricing_model' | 'bundle_short_count' | 'short_amount'>) {
  if (setting.pricing_model === 'bundle' && setting.bundle_short_count > 0) return null;
  return setting.short_amount;
}
