export const handsfreeFlags = {
  handsfree: { type: "boolean" },
  "no-handsfree": { type: "boolean" },
  "handsfree-reply-stream": { type: "string" },
} as const;

export const handsfreeOn = (values: { readonly handsfree?: boolean | undefined; readonly "no-handsfree"?: boolean | undefined }): boolean =>
  values.handsfree === true && values["no-handsfree"] !== true;
