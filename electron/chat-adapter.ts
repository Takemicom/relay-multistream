export type ChatConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';
export interface ChatAdapter<Config> {
  status(): ChatConnectionState;
  connect(config: Config): Promise<void>;
  disconnect(): void;
  send(text: string, replyId?: string): Promise<boolean>;
}
