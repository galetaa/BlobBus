import type { AppProps } from 'next/app'
import '../ui/style.css'
import '../ui/overview.css'
export default function App({ Component, pageProps }: AppProps) {
  return <Component {...pageProps} />
}
