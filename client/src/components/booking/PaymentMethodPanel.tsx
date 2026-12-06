import React, { useState } from 'react';
import { Building2, Check, Copy, CreditCard, Loader2, QrCode, ShieldCheck } from 'lucide-react';
import type { Payment } from '../../types';

export type PaymentChannel = 'SEPAY' | 'VNPAY';

interface PaymentMethodSelectorProps {
  channel: PaymentChannel;
  onChange: (channel: PaymentChannel) => void;
  disabled?: boolean;
  /**
   * Which routes the server will actually accept, from GET /payments/channels.
   *
   * Defaults to both so the panel renders before the lookup resolves. An operator can switch
   * a provider off server-side, and offering a choice that answers 503 is worse than not
   * offering it at all.
   */
  available?: { sepay: boolean; vnpay: boolean } | null;
}

/**
 * Lets the customer pick between the two live payment routes.
 *
 * Both stay available deliberately: SePay covers bank transfer, VNPAY covers cards. The
 * choice is made before a provider payment is created, because each provider issues its
 * own instrument (a virtual account vs. a redirect URL) and switching afterwards means
 * the first attempt is already pending and blocked by the gateway-side guards.
 */
export const PaymentMethodSelector: React.FC<PaymentMethodSelectorProps> = ({
  channel,
  onChange,
  disabled,
  available,
}) => {
  const options: Array<{
    id: PaymentChannel;
    title: string;
    tag: string;
    description: string;
    icon: React.ReactNode;
    channels: Array<{ icon: React.ReactNode; label: string }>;
  }> = [
    {
      id: 'SEPAY',
      title: 'Chuyển khoản ngân hàng (SePay)',
      tag: 'Khuyến nghị',
      description:
        'Hệ thống cấp một số tài khoản riêng cho đơn của bạn. Chuyển đúng số tiền và nội dung, vé được xác nhận tự động trong vài giây.',
      icon: <Building2 size={16} className="text-[#FCFC65]" />,
      channels: [
        { icon: <QrCode size={16} className="text-[#FCFC65]" />, label: 'QR chuyển khoản' },
        { icon: <Building2 size={16} className="text-[#74CFCF]" />, label: 'Internet Banking' },
        { icon: <ShieldCheck size={16} className="text-emerald-400" />, label: 'Xác nhận tự động' },
      ],
    },
    {
      id: 'VNPAY',
      title: 'Cổng thanh toán VNPAY',
      tag: 'Thẻ',
      description:
        'Chuyển sang cổng VNPAY để thanh toán bằng thẻ ATM, Visa/Master/JCB hoặc quét QR. Sau khi hoàn tất bạn được đưa về trang kết quả.',
      icon: <CreditCard size={16} className="text-[#74CFCF]" />,
      channels: [
        { icon: <QrCode size={16} className="text-[#FCFC65]" />, label: 'VNPAY-QR' },
        { icon: <CreditCard size={16} className="text-[#74CFCF]" />, label: 'Thẻ ATM / 40+ Ngân hàng' },
        { icon: <ShieldCheck size={16} className="text-emerald-400" />, label: 'Visa · Master · JCB' },
      ],
    },
  ];

  // Hide routes the server has switched off. A single remaining option still renders: the
  // customer should see what they are using, not face an empty panel.
  const visible = options.filter((option) =>
    option.id === 'SEPAY' ? available?.sepay !== false : available?.vnpay !== false,
  );

  return (
    <div className="space-y-3">
      {visible.map((option) => {
        const selected = channel === option.id;
        return (
          <button
            key={option.id}
            type="button"
            disabled={disabled}
            onClick={() => onChange(option.id)}
            className={`w-full text-left p-5 rounded-2xl border-2 transition ${
              selected
                ? 'bg-[#14141E] border-[#FCFC65]/80 shadow-lg shadow-black/40'
                : 'bg-[#101018] border-[#242434] hover:border-[#3A3A4E]'
            } ${disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div
                  className={`w-5 h-5 mt-0.5 rounded-full border flex items-center justify-center shrink-0 ${
                    selected ? 'border-[#FCFC65] bg-[#FCFC65]' : 'border-[#4A4A5E]'
                  }`}
                >
                  {selected && <Check size={12} className="text-[#08080C]" strokeWidth={3} />}
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-bold text-white text-sm">{option.title}</span>
                    <span className="text-[10px] font-semibold uppercase px-2 py-0.5 rounded bg-[#FCFC65]/20 text-[#FCFC65] border border-[#FCFC65]/40">
                      {option.tag}
                    </span>
                  </div>
                  <p className="text-xs text-[#A0A0B2] leading-relaxed mt-1.5">{option.description}</p>
                </div>
              </div>
              {option.icon}
            </div>

            {selected && (
              <div className="mt-3 pl-8 grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                {option.channels.map((item) => (
                  <div
                    key={item.label}
                    className="p-2.5 rounded-xl bg-[#1A1A26] border border-[#2A2A3C] flex items-center gap-2"
                  >
                    {item.icon}
                    <span className="text-[11px] text-white font-medium">{item.label}</span>
                  </div>
                ))}
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
};

interface VirtualAccountPanelProps {
  payment: Payment;
  amount: number;
  bookingCode: string;
  secondsLeft: number;
  isPolling: boolean;
  onCheckStatus: () => void;
}

/** One row of transfer details with a copy affordance. */
const CopyRow: React.FC<{ label: string; value: string; emphasize?: boolean }> = ({
  label,
  value,
  emphasize,
}) => {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard can be blocked (insecure context, permissions); the value stays visible.
    }
  };
  return (
    <div className="flex items-center justify-between gap-3 py-2 border-b border-[#1E1E2C] last:border-0">
      <span className="text-[11px] text-[#8E8E9E] shrink-0">{label}</span>
      <div className="flex items-center gap-2 min-w-0">
        <span
          className={`text-xs font-mono truncate ${
            emphasize ? 'text-[#FCFC65] font-bold' : 'text-white'
          }`}
        >
          {value}
        </span>
        <button
          type="button"
          onClick={copy}
          className="p-1.5 rounded-lg bg-[#1A1A26] border border-[#2A2A3C] hover:border-[#FCFC65]/60 shrink-0"
          aria-label={`Sao chép ${label}`}
        >
          {copied ? (
            <Check size={12} className="text-emerald-400" />
          ) : (
            <Copy size={12} className="text-[#8E8E9E]" />
          )}
        </button>
      </div>
    </div>
  );
};

/**
 * Builds a VietQR image URL for the virtual account.
 *
 * `vietqr.app/img` is the endpoint SePay documents (qr.sepay.vn/img serves the same
 * image). The QR is "dynamic": amount and description are embedded, so scanning it with
 * a banking app fills every field. That matters because the content is what SePay uses to
 * match the transfer to the order — typing a 19-character VA by hand is the easiest way
 * to lose a payment.
 *
 * Returns null when the bank or account is missing rather than emitting a broken image.
 */
function buildQrUrl(account: {
  accountNumber: string;
  bank: string | null;
  orderCode: string | null;
}, amount: number): string | null {
  if (!account.bank || !account.accountNumber) return null;
  const params = new URLSearchParams({
    acc: account.accountNumber,
    bank: account.bank,
    amount: String(Math.round(amount)),
  });
  const description = account.orderCode ?? account.accountNumber;
  if (description) params.set('des', description);
  return `https://vietqr.app/img?${params.toString()}`;
}

/**
 * Shows the virtual account the customer must transfer to.
 *
 * The transfer content matters more than the account number: SePay matches the incoming
 * transfer to this order by the code embedded in the content. Paying the right amount to
 * the right account with the wrong content leaves the money received but the booking
 * unconfirmed, so that field is the visually emphasised one and the QR carries it too.
 */
export const VirtualAccountPanel: React.FC<VirtualAccountPanelProps> = ({
  payment,
  amount,
  bookingCode,
  secondsLeft,
  isPolling,
  onCheckStatus,
}) => {
  const account = payment.virtualAccount;
  const [copiedAll, setCopiedAll] = useState(false);
  const [qrFailed, setQrFailed] = useState(false);
  const minutes = Math.floor(secondsLeft / 60);
  const seconds = secondsLeft % 60;
  const countdown = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  const urgent = secondsLeft <= 120;

  if (!account?.accountNumber) {
    return (
      <div className="p-5 rounded-2xl bg-[#14141E] border border-[#3A2A2A] space-y-3">
        <div className="flex items-center gap-2 text-sm font-bold text-white">
          <Loader2 size={16} className={isPolling ? 'animate-spin text-[#FCFC65]' : 'text-[#8E8E9E]'} />
          <span>Đang chờ tài khoản thanh toán</span>
        </div>
        <p className="text-xs text-[#A0A0B2] leading-relaxed">
          Chưa nhận được số tài khoản từ SePay cho đơn này. Bấm kiểm tra lại — nếu vẫn
          không có, hãy quay lại chọn ghế và thử lại.
        </p>
        <button
          type="button"
          onClick={onCheckStatus}
          className="w-full py-2.5 rounded-xl bg-[#1A1A26] border border-[#2A2A3C] text-white text-xs font-semibold hover:border-[#FCFC65]/60"
        >
          Kiểm tra lại
        </button>
      </div>
    );
  }

  const transferContent = account.orderCode ?? account.accountNumber;
  const qrUrl = buildQrUrl(
    { accountNumber: account.accountNumber, bank: account.bank, orderCode: account.orderCode },
    amount,
  );

  const copyAll = async () => {
    const text = [
      `Ngân hàng: ${account.bank ?? ''}`,
      `Số tài khoản: ${account.accountNumber}`,
      `Chủ tài khoản: ${account.holder ?? ''}`,
      `Số tiền: ${amount.toLocaleString('vi-VN')}đ`,
      `Nội dung: ${transferContent}`,
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedAll(true);
      setTimeout(() => setCopiedAll(false), 1500);
    } catch {
      /* Clipboard unavailable; the values remain on screen. */
    }
  };

  return (
    <div className="p-5 rounded-2xl bg-[#14141E] border-2 border-[#FCFC65]/60 space-y-4 shadow-lg shadow-black/40">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Building2 size={16} className="text-[#FCFC65]" />
          <span className="font-bold text-white text-sm">Thông tin chuyển khoản</span>
        </div>
        <span
          className={`text-xs font-mono font-bold px-2 py-1 rounded-lg ${
            urgent
              ? 'bg-red-500/15 text-red-400 border border-red-500/40'
              : 'bg-[#1A1A26] text-[#FCFC65] border border-[#2A2A3C]'
          }`}
        >
          {countdown}
        </span>
      </div>

      {/* QR first: scanning fills every field, which is the reliable path. */}
      {qrUrl && !qrFailed && (
        <div className="flex flex-col items-center gap-2 py-1">
          <div className="p-2 rounded-2xl bg-white">
            <img
              src={qrUrl}
              alt="Mã QR chuyển khoản"
              width={176}
              height={176}
              className="w-44 h-44 block"
              onError={() => setQrFailed(true)}
            />
          </div>
          <p className="text-[11px] text-[#8E8E9E] text-center">
            Mở app ngân hàng và quét mã — số tiền và nội dung được điền sẵn
          </p>
        </div>
      )}

      <div className="rounded-xl bg-[#0D0D14] border border-[#242434] px-3 py-1">
        <CopyRow label="Ngân hàng" value={account.bank ?? '—'} />
        <CopyRow label="Số tài khoản" value={account.accountNumber} />
        <CopyRow label="Chủ tài khoản" value={account.holder ?? '—'} />
        <CopyRow label="Số tiền" value={`${amount.toLocaleString('vi-VN')}đ`} />
        <CopyRow label="Nội dung" value={transferContent} emphasize />
      </div>

      <div className="flex items-start gap-2 p-3 rounded-xl bg-[#2A2410] border border-[#FCFC65]/30">
        <ShieldCheck size={14} className="text-[#FCFC65] shrink-0 mt-0.5" />
        <p className="text-[11px] text-[#C8C8D8] leading-relaxed">
          Ghi <strong className="text-[#FCFC65]">đúng nội dung</strong> và{' '}
          <strong className="text-[#FCFC65]">đúng số tiền</strong>. Sai nội dung, hệ thống
          không tự khớp được đơn và vé sẽ không được cấp.
        </p>
      </div>

      <div className="flex gap-2">
        <button
          type="button"
          onClick={copyAll}
          className="flex-1 py-2.5 rounded-xl bg-[#FCFC65] text-[#08080C] text-xs font-bold hover:bg-[#EAEA48] flex items-center justify-center gap-2"
        >
          {copiedAll ? <Check size={14} /> : <Copy size={14} />}
          <span>{copiedAll ? 'Đã sao chép' : 'Sao chép tất cả'}</span>
        </button>
        <button
          type="button"
          onClick={onCheckStatus}
          disabled={isPolling}
          className="px-4 py-2.5 rounded-xl bg-[#1A1A26] border border-[#2A2A3C] text-white text-xs font-semibold hover:border-[#FCFC65]/60 disabled:opacity-50 flex items-center gap-2"
        >
          <Loader2 size={14} className={isPolling ? 'animate-spin' : ''} />
          <span>{isPolling ? 'Đang kiểm tra' : 'Kiểm tra'}</span>
        </button>
      </div>

      <p className="text-[10px] text-[#6E6E80] text-center">
        Đơn {bookingCode} · Hệ thống tự xác nhận khi nhận được tiền
      </p>
    </div>
  );
};
