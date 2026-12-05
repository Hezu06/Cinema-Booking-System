export function parseVnpayDate(value?: string): Date | undefined {
  if (!value || !/^\d{14}$/.test(value)) return undefined;
  const year = value.slice(0, 4);
  const month = value.slice(4, 6);
  const day = value.slice(6, 8);
  const hour = value.slice(8, 10);
  const minute = value.slice(10, 12);
  const second = value.slice(12, 14);
  const date = new Date(
    `${year}-${month}-${day}T${hour}:${minute}:${second}+07:00`,
  );
  return Number.isFinite(date.getTime()) ? date : undefined;
}
