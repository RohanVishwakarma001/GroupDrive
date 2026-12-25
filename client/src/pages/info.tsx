// Help and legal pages.
import type { ReactNode } from 'react'
import { splitToken } from '../../../shared/rules.ts'
import { rupees } from '../lib/format.ts'
import { useRules, useTitle } from '../lib/hooks.ts'
import { t } from '../lib/i18n.ts'
import { ButtonLink, Loaded, Notice } from '../ui.tsx'

/** A simple page of text. */
const Article = ({ title, children }: { title: string; children: ReactNode }) => {
  useTitle(title)
  return (
    <article className="mx-auto max-w-2xl space-y-5 px-4 py-10 [&_h2]:pt-6">
      <h1>{title}</h1>
      {children}
    </article>
  )
}

/** Explains the deal using the current rules. */
export function HowItWorksPage() {
  const rules = useRules()
  return (
    <Article title={t('How it works')}>
      <Loaded query={rules}>
        {(r) => {
          const steps: [string, string][] = [
            [
              t('Reserve a place'),
              t(
                'Pick a car, variant and colour. It is free, and you can hold up to {n} places at once.',
                { n: r.maxReservations },
              ),
            ],
            [
              t('Pay a refundable token'),
              t(
                'When {min} people have joined, everyone has {h} hours to pay {token}. If too few pay, there is one {d}-day extension.',
                {
                  min: r.minBuyers,
                  h: r.paymentHours,
                  token: rupees(r.tokenPaise),
                  d: r.extensionDays,
                },
              ),
            ],
            [
              t('Dealers compete'),
              t(
                'Dealers of that brand send sealed offers for {h} hours. Then each one sees only their rank and can lower their price once more.',
                { h: r.biddingHours },
              ),
            ],
            [
              t('Compare and decide'),
              t(
                'You see every offer in full, with your on-road price. Accept or opt out within {h} hours. No answer counts as opting out, with a full refund.',
                { h: r.confirmationHours },
              ),
            ],
            [
              t('The dealer books your car'),
              t(
                'The dealer has {d} days to upload a receipt showing your whole token credited. The token is only released when you agree the receipt is right.',
                { d: r.bookingDays },
              ),
            ],
            [
              t('Pay the dealer and collect'),
              t(
                'You pay the rest directly to the dealer. GroupDrive never handles the car payment.',
              ),
            ],
          ]
          return (
            <>
              <ol className="space-y-6">
                {steps.map(([title, body], i) => (
                  <li key={title} className="grid grid-cols-[2.5rem_1fr]">
                    <span className="num text-2xl leading-tight font-semibold text-amber-deep">
                      {i + 1}
                    </span>
                    <div>
                      <h2 className="!pt-0 text-xl">{title}</h2>
                      <p className="mt-1">{body}</p>
                    </div>
                  </li>
                ))}
              </ol>
              <h2>{t('When do I get my token back?')}</h2>
              <ul className="list-disc space-y-2 pl-5">
                <li>{t('You leave, or do not answer, before accepting an offer: full refund.')}</li>
                <li>{t('No dealer makes an offer, or the group ends: full refund.')}</li>
                <li>
                  {t(
                    'Your loan is rejected or the dealer lets you down before booking: full refund once we have checked the evidence.',
                  )}
                </li>
                <li>
                  <strong>{t('You accept and then back out: the token is not returned.')}</strong>
                </li>
              </ul>
              <h2>{t('How GroupDrive earns')}</h2>
              <p>
                {t(
                  'From each {token} token, GroupDrive keeps {fee} including GST, and the dealer receives {dealer}. The dealer still credits you the full {token}.',
                  {
                    token: rupees(r.tokenPaise),
                    fee: rupees(splitToken(r).platformPaise),
                    dealer: rupees(splitToken(r).dealerPaise),
                  },
                )}
              </p>
              <h2>{t('What if people drop out?')}</h2>
              <p>
                {t(
                  'The price holds if up to {p}% of paid members leave. Beyond that, a lower discount level may apply. You would be asked again and could still leave with a full refund.',
                  { p: r.dropoutPercent },
                )}
              </p>
              <ButtonLink to="/cars">{t('Find your car')}</ButtonLink>
            </>
          )
        }}
      </Loaded>
    </Article>
  )
}

/** Information for dealers. */
export function DealersInfoPage() {
  const r = useRules().data
  return (
    <Article title={t('Sell to a whole group at once')}>
      <p className="text-lg">
        {t(
          'GroupDrive brings you buyers who have picked a model, chosen variants and paid a token. You decide what to offer them.',
        )}
      </p>
      <h2>{t('How bidding works')}</h2>
      <ul className="list-disc space-y-2 pl-5">
        <li>
          {t(
            'Before a group opens, at least one dealer agrees minimum discounts for each group size.',
          )}
        </li>
        <li>
          {t(
            'Your offer stays private from other dealers. After bidding closes you see your own rank, never their prices.',
          )}
        </li>
        <li>{t('You can lower your offer once more in the final round.')}</li>
        <li>
          {t(
            'The lowest total for the whole group wins. Ties go to the dealer who reached that price first.',
          )}
        </li>
      </ul>
      <h2>{t('What it costs')}</h2>
      {r && (
        <p>
          {t(
            "Nothing to join or bid. When a booking is agreed, GroupDrive keeps {fee} of the buyer's {token} token, including GST. You receive {dealer} and credit the buyer the full {token}.",
            {
              fee: rupees(splitToken(r).platformPaise),
              token: rupees(r.tokenPaise),
              dealer: rupees(splitToken(r).dealerPaise),
            },
          )}
        </p>
      )}
      <h2>{t('Joining')}</h2>
      <p>
        {t(
          'During the pilot we invite dealers individually. You will need your GST certificate, dealership licence and manufacturer authorisation.',
        )}
      </p>
      <div className="flex flex-wrap gap-3">
        <ButtonLink to="/support">{t('Contact us')}</ButtonLink>
        <ButtonLink look="quiet" to="/staff/login">
          {t('Dealer login')}
        </ButtonLink>
      </div>
    </Article>
  )
}

/** Set with VITE_SUPPORT_EMAIL. */
const supportEmail = import.meta.env.VITE_SUPPORT_EMAIL as string | undefined
export function SupportPage() {
  return (
    <Article title={t('Support')}>
      <p>
        {t(
          'For a problem with an order, open the order in your account and choose "Report a problem". That sends us the details we need, and your token stays held while we look.',
        )}
      </p>
      <div>
        <ButtonLink to="/account">{t('Go to my account')}</ButtonLink>
      </div>
      <h2>{t('Anything else')}</h2>
      {supportEmail ? (
        <p>
          <a className="prose-link" href={`mailto:${supportEmail}`}>
            {supportEmail}
          </a>
        </p>
      ) : (
        <Notice tone="warn">{t('The support address has not been set yet.')}</Notice>
      )}
    </Article>
  )
}

/** Shown on legal pages until a lawyer has approved them. */
const Draft = () => (
  <Notice tone="warn">
    {t(
      'Draft for the pilot. A lawyer must review and complete this page before real customers use GroupDrive.',
    )}
  </Notice>
)
/** Draft terms. */
export function TermsPage() {
  const r = useRules().data
  const token = r ? rupees(r.tokenPaise) : t('the token')
  return (
    <Article title={t('Terms')}>
      <Draft />
      <h2>{t('What GroupDrive does')}</h2>
      <p>
        {t(
          "GroupDrive brings buyers of the same car together and lets dealers make offers. The sale is between you and the dealer. Warranty, delivery and the car itself are the dealer's responsibility.",
        )}
      </p>
      <h2>{t('Discount levels')}</h2>
      <p>
        {t(
          'The discounts shown are minimums agreed with a dealer before the group opened. A dealer may offer more. If no dealer makes an offer, there is no sale and your token is refunded.',
        )}
      </p>
      <h2>{t('Token')}</h2>
      <p>
        {t(
          'The token is {token}. It is held by our payment partner. It is refunded in full if you leave before accepting an offer, if you do not answer, or if the group ends. If you accept an offer and then back out, it is not refunded. If your loan is rejected, or the dealer does not keep to the offer, before you agree the booking receipt, you can claim a full refund with evidence.',
          { token },
        )}
      </p>
      <h2>{t('Your part')}</h2>
      <p>
        {t(
          'Use one account, give accurate details, and be 18 or older. Check the booking receipt carefully, because agreeing to it releases your token.',
        )}
      </p>
    </Article>
  )
}
/** Draft privacy notice. */
export function PrivacyPage() {
  return (
    <Article title={t('Privacy')}>
      <Draft />
      <h2>{t('What we collect')}</h2>
      <p>
        {t(
          'Your name, phone number, email if you give one, city, and the cars, groups, payments and orders you make. We do not ask for Aadhaar or PAN. Card and bank details go to the payment company, not to us.',
        )}
      </p>
      <h2>{t('Who sees it')}</h2>
      <p>
        {t(
          'Other members see only your first initial. Dealers see your contact details only if you accept their offer and agree to share them. GroupDrive staff can see your records to help you, and each view is logged.',
        )}
      </p>
      <h2>{t('Your choices')}</h2>
      <p>
        {t(
          'You can download your data, correct it, or delete your account from your profile. We keep payment and order records without your personal details where the law requires it.',
        )}
      </p>
      <h2>{t('Cookies')}</h2>
      <p>
        {t(
          'We only use the cookies needed to keep you logged in. There is no advertising or tracking.',
        )}
      </p>
    </Article>
  )
}
