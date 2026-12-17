export type PhoneSource = { kind: 'self' } | { kind: 'platform'; groupId: string } | { kind: 'provider'; id: string }
export interface PhoneModelChoice {
  engine: import('./base').EngineId
  model: string
  source: PhoneSource
  name: string
  rate?: number
  billing?: string
}

export interface PhoneSources {
  platform: { id: string; name: string; rate: number; billing?: string; models: string[] }[] | null
  platformError: string | null
  providers: { id: string; name: string; models: string[] }[]
  modelEfforts?: Record<string, import('./base').Effort[]>
  canPickSource?: boolean
  composer?: boolean
  desktopPermissions?: boolean
  /** 电脑支持恢复子会话权限跟随，操作仍需 desktopPermissions 授权 */
  supportsDelegationFollow?: boolean
}
