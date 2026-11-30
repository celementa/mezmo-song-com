import { Link } from 'react-router-dom'

import { legalDocPath, type LegalEntity } from '@/lib/site'
import { useTr } from '@/lib/lang'

/**
 * Две обязательные галочки перед оплатой: оферта (+ политика ИБ) и согласие
 * на обработку ПДн (+ политика конфиденциальности). Живут на шаге перед
 * оплатой, а не на самом экране оплаты — так их видно до кнопки «Оплатить»,
 * но они не удлиняют платёжный экран.
 */
export function PaymentConsents({
  entity,
  offerAgreed,
  dataAgreed,
  onOfferChange,
  onDataChange,
}: {
  entity: LegalEntity
  offerAgreed: boolean
  dataAgreed: boolean
  onOfferChange: (checked: boolean) => void
  onDataChange: (checked: boolean) => void
}) {
  const tr = useTr()
  const linkClass = 'font-semibold text-[#8a6621] underline underline-offset-2 hover:text-[#151210]'

  return (
    <div className="mt-4 space-y-3 text-xs leading-relaxed text-[#3b352f]">
      <label className="flex cursor-pointer items-start gap-3">
        <input
          type="checkbox"
          checked={offerAgreed}
          onChange={(e) => onOfferChange(e.target.checked)}
          className="mt-0.5 h-4 w-4 shrink-0 accent-[#B9852E]"
        />
        <span>
          {tr('Я принимаю', 'I accept the')}{' '}
          <Link to={legalDocPath('terms', entity)} target="_blank" className={linkClass}>
            {tr('Пользовательское соглашение', 'Terms of Service')}
          </Link>{' '}
          {tr('(публичную оферту)', '(public offer)')}
          {tr(', включая', ', including the')}{' '}
          <Link to={legalDocPath('security', entity)} target="_blank" className={linkClass}>
            {tr('Политику информационной безопасности', 'Information Security Policy')}
          </Link>
          .
        </span>
      </label>

      <label className="flex cursor-pointer items-start gap-3">
        <input
          type="checkbox"
          checked={dataAgreed}
          onChange={(e) => onDataChange(e.target.checked)}
          className="mt-0.5 h-4 w-4 shrink-0 accent-[#B9852E]"
        />
        <span>
          {tr('Я даю', 'I give my')}{' '}
          <Link to={legalDocPath('consent', entity)} target="_blank" className={linkClass}>
            {tr('согласие на обработку персональных данных', 'consent to the processing of personal data')}
          </Link>{' '}
          {tr('в соответствии с', 'in accordance with the')}{' '}
          <Link to={legalDocPath('privacy', entity)} target="_blank" className={linkClass}>
            {tr('Политикой конфиденциальности', 'Privacy Policy')}
          </Link>
          .
        </span>
      </label>
    </div>
  )
}
