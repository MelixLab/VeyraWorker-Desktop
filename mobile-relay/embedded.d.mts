export type Device = { fingerprint: string; approved: boolean };
export type ProfileReason = 'LAN_PROFILE_UNAVAILABLE' | 'LAN_INTERFACE_CHANGED';
export type EmbeddedRelay = {profileReason():ProfileReason|undefined; origin: string; base: string; token: string; devices(): Device[]; issue(): {expiresAt:number;qrPayload:string}; confirm(fp:string):void; revoke(fp:string):void; close():Promise<void>};
export function startEmbedded(dir:string, onProfileChange:(reason:'LAN_INTERFACE_CHANGED')=>void): Promise<EmbeddedRelay>;
