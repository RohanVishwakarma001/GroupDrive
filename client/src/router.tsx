// Every page address and who it is for.
import { lazy, Suspense } from 'react'
import { createBrowserRouter } from 'react-router'
import { Area, Crash, Layout, NotFound } from './layout.tsx'
import { Loading } from './ui.tsx'
import {
  AccountPage,
  NotificationsPage,
  OrderPage,
  PaymentPage,
  SettingsPage,
  TestPaymentPage,
} from './pages/account.tsx'
import { CarPage, CarsPage, HomePage } from './pages/cars.tsx'
import { GroupPage } from './pages/group.tsx'
import {
  DealersInfoPage,
  HowItWorksPage,
  PrivacyPage,
  SupportPage,
  TermsPage,
} from './pages/info.tsx'
import { ForgotPage, LoginPage, SetupPage, StaffLoginPage } from './pages/login.tsx'

/** Staff areas load only when opened, so buyers download less. */
const DealerArea = lazy(() => import('./pages/dealer.tsx'))
const AdminArea = lazy(() => import('./pages/admin.tsx'))
const wait = (
  <div className="page py-8">
    <Loading />
  </div>
)

export const router = createBrowserRouter([
  {
    element: <Layout />,
    errorElement: <Crash />,
    children: [
      { path: '/', element: <HomePage /> },
      { path: '/cars', element: <CarsPage /> },
      { path: '/cars/:slug', element: <CarPage /> },
      { path: '/groups/:id', element: <GroupPage /> },
      { path: '/how-it-works', element: <HowItWorksPage /> },
      { path: '/dealers', element: <DealersInfoPage /> },
      { path: '/support', element: <SupportPage /> },
      { path: '/terms', element: <TermsPage /> },
      { path: '/privacy', element: <PrivacyPage /> },
      { path: '/login', element: <LoginPage /> },
      { path: '/staff/login', element: <StaffLoginPage /> },
      { path: '/staff/forgot', element: <ForgotPage /> },
      { path: '/staff/setup', element: <SetupPage /> },
      {
        path: '/notifications',
        element: (
          <Area roles={['buyer', 'dealer', 'admin', 'owner']}>
            <NotificationsPage />
          </Area>
        ),
      },
      {
        path: '/account',
        element: (
          <Area roles={['buyer']}>
            <AccountPage />
          </Area>
        ),
      },
      {
        path: '/account/settings',
        element: (
          <Area roles={['buyer']}>
            <SettingsPage />
          </Area>
        ),
      },
      {
        path: '/account/orders/:id',
        element: (
          <Area roles={['buyer']}>
            <OrderPage />
          </Area>
        ),
      },
      {
        path: '/account/payments/:id',
        element: (
          <Area roles={['buyer']}>
            <PaymentPage />
          </Area>
        ),
      },
      {
        path: '/test-payment/:orderId',
        element: (
          <Area roles={['buyer']}>
            <TestPaymentPage />
          </Area>
        ),
      },
      {
        path: '/dealer/*',
        element: (
          <Area roles={['dealer']}>
            <Suspense fallback={wait}>
              <DealerArea />
            </Suspense>
          </Area>
        ),
      },
      {
        path: '/admin/*',
        element: (
          <Area roles={['admin', 'owner']}>
            <Suspense fallback={wait}>
              <AdminArea />
            </Suspense>
          </Area>
        ),
      },
      { path: '*', element: <NotFound /> },
    ],
  },
])
