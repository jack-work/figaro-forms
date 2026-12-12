export const shortAria = (aria: string): string => aria.slice(0, 8);

export const cutIds = (line: string): string => line.replace(/\b([0-9a-f]{8})[0-9a-f]{24}\b/g, "$1");
