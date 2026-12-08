// Synthetic fixture identities map to distinct owner scopes. The Health
// workspace is shared, but each login owns separate Finance and Weight data.
export const fixtureOwners: Record<string, string> = {
  demo: 'A',
  'demo-peer': 'B',
  'demo-two': 'C'
};

export function fixtureOwner(username: string): string {
  return fixtureOwners[username] ?? username;
}
