export function smallTalk(text: string): string | null;
export function twoDayWeightDetails(text: string, today: string): { dates: string[]; amount: number } | null;
export function readConversationData(
  text: string,
  options: {
    api: (path: string) => Promise<unknown>;
    today: string;
    zone: string;
  }
): Promise<string | null>;
