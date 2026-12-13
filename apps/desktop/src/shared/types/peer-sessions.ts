export interface PeerHost {
  id: string
  name: string
  online: boolean
  access: 'off' | 'view' | 'act'
}

export interface PeerSession {
  id: string
  title: string
  model: string
  state: 'idle' | 'running' | 'error'
  updatedAt: number
  turnId: string | null
}

export interface PeerMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: number
}

export interface PeerPage {
  session: PeerSession
  messages: PeerMessage[]
  before: string | null
  seq: number
}

export interface PeerChange {
  hostId: string
  sessionId?: string
  revoked?: boolean
  offline?: boolean
}
