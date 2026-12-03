// Shared deploy-config check: wrangler vars ship as this placeholder until the creator sets them.
export const PLACEHOLDER = 'set-before-deploy';
export const configured = (v) => typeof v === 'string' && v.trim() !== '' && v.trim() !== PLACEHOLDER;
