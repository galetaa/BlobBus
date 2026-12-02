import type { AppProps } from 'next/app'
import { NavigationProtection } from '../ui/unsaved-changes'
import '../ui/style.css'
import '../ui/operations.css'
import '../ui/method.css'
import '../ui/research.css'
import '../ui/workbench.css'
export default function App({ Component, pageProps }: AppProps) {
  return <><NavigationProtection /><Component {...pageProps} /></>
}
