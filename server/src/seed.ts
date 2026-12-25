// Fills an empty local database with made-up data.
import { hash } from '@node-rs/argon2'
import { DEFAULT_RULES } from '../../shared/rules.ts'
import { encrypt } from './lib/crypto.ts'
import { logger } from './lib/logger.ts'
import { Agreement, Brand, Car, Dealer, User, Variant } from './models.ts'

/**
 * Sample data for local development only. Cars, prices, dealers and discounts are invented.
 * It never runs when MONGODB_URI is set.
 */
export const TEST_PASSWORD = 'groupdrive-local-test'
/** Get a current code with: npm run code --prefix server -- owner@test.local */
export const TEST_ACCOUNTS: Record<string, string> = {
  'owner@test.local': 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
  'dealer1@test.local': 'KRSXG5CTMVRXEZLUKRSXG5CTMVRXEZLU',
  'dealer2@test.local': 'MFRGGZDFMZTWQ2LKMFRGGZDFMZTWQ2LK',
  'dealer3@test.local': 'NBSWY3DPO5XXE3DENBSWY3DPO5XXE3DE',
}

/** Prices below are written in rupees and saved in paise. */
const rupees = (amount: number) => amount * 100
const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-')

/** Does nothing once any user exists, so your local data is never overwritten. */
export async function seedIfEmpty() {
  if (await User.exists({})) return
  const passwordHash = await hash(TEST_PASSWORD)
  const staff = (email: string, role: 'owner' | 'dealer', name: string) =>
    User.create({
      role,
      name,
      email,
      passwordHash,
      totpSecret: encrypt(TEST_ACCOUNTS[email]!),
      totpEnabled: true,
    })
  await staff('owner@test.local', 'owner', 'Test Owner')

  const brands = await Brand.create([
    { name: 'Northline', slug: 'northline' },
    { name: 'Veera', slug: 'veera' },
  ])
  const colours = ['Pearl White', 'Graphite Grey', 'Lake Blue', 'Brick Red']
  const cars = [
    {
      brand: 0,
      name: 'Tarai',
      body: 'suv',
      ready: true,
      description: 'A sample compact SUV with seating for five.',
      variants: [
        ['Base', 'petrol', 'manual', 1_049_000],
        ['Plus', 'petrol', 'manual', 1_229_000],
        ['Plus', 'petrol', 'automatic', 1_369_000],
        ['Top', 'diesel', 'automatic', 1_649_000],
      ],
    },
    {
      brand: 0,
      name: 'Sahas',
      body: 'hatchback',
      ready: true,
      description: 'A sample city hatchback, easy to park and cheap to run.',
      variants: [
        ['Base', 'petrol', 'manual', 649_000],
        ['Plus', 'cng', 'manual', 759_000],
        ['Top', 'petrol', 'automatic', 849_000],
      ],
    },
    {
      brand: 1,
      name: 'Ganga',
      body: 'sedan',
      ready: false,
      description: 'A sample family sedan with a large boot.',
      variants: [
        ['Base', 'petrol', 'manual', 1_129_000],
        ['Top', 'hybrid', 'automatic', 1_799_000],
      ],
    },
    {
      brand: 1,
      name: 'Parivar',
      body: 'mpv',
      ready: false,
      description: 'A sample three-row car for larger families.',
      variants: [
        ['Base', 'cng', 'manual', 1_089_000],
        ['Plus', 'petrol', 'automatic', 1_329_000],
      ],
    },
  ] as const

  const dealers = []
  for (const [i, name] of [
    'Rajpur Road Motors (sample)',
    'Clock Tower Cars (sample)',
    'Doon Valley Autos (sample)',
  ].entries()) {
    const user = await staff(`dealer${i + 1}@test.local`, 'dealer', name)
    dealers.push(
      await Dealer.create({
        user: user._id,
        legalName: name,
        gstin: `05ABCDE123${i}F1Z${i}`,
        phone: `013500000${i}0`,
        address: 'Dehradun',
        brands: [brands[0]!._id],
        status: 'verified',
        vendorId: `test-vendor-${i + 1}`,
        vendorApproved: true,
      }),
    )
  }
  for (const c of cars) {
    const car = await Car.create({
      brand: brands[c.brand]!._id,
      name: c.name,
      slug: slug(`${brands[c.brand]!.name} ${c.name}`),
      body: c.body,
      description: c.description,
    })
    const variants = await Variant.create(
      c.variants.map(([name, fuel, gearbox, price]) => ({
        car: car._id,
        name,
        fuel,
        gearbox,
        exShowroomPaise: rupees(price),
        colours,
      })),
    )
    if (!c.ready) continue
    await Agreement.create({
      dealer: dealers[0]!._id,
      car: car._id,
      status: 'accepted',
      respondedAt: new Date(),
      validUntil: new Date(Date.now() + 180 * 86_400_000),
      minimums: variants.map((v) => ({
        variantId: v.id,
        tiers: DEFAULT_RULES.tierSizes.map((size, i) => ({
          size,
          discountPaise: rupees(
            [20_000, 30_000, 40_000][i]! * (v.exShowroomPaise > rupees(1_000_000) ? 1.5 : 1),
          ),
        })),
      })),
    })
  }
  logger.info('Added sample cars, dealers and test accounts')
}
