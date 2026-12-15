export interface MockRequest {
  method: string;
  path: string;
  authorization: string | null;
  body: any;
}

export interface MockProvider {
  url: string;
  port: number;
  requests: MockRequest[];
  /** Holds image requests unanswered until the returned function is called. */
  holdImages(): () => void;
  close(): Promise<void>;
}

export const MOCK_PNG_BASE64: string;
export const MOCK_MODELS: string[];
export function startMockProvider(port?: number): Promise<MockProvider>;
