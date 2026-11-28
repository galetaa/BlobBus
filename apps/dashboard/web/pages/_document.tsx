import Document, {
  Head,
  Html,
  Main,
  NextScript,
  type DocumentContext,
  type DocumentInitialProps,
} from 'next/document'
export default class BlobDocument extends Document<
  DocumentInitialProps & { nonce?: string }
> {
  static async getInitialProps(ctx: DocumentContext) {
    return {
      ...(await Document.getInitialProps(ctx)),
      nonce: ctx.req?.headers['x-bb-render-nonce'] as string | undefined,
    }
  }
  render() {
    return (
      <Html lang="ru">
        <Head nonce={this.props.nonce} />
        <body>
          <Main />
          <NextScript nonce={this.props.nonce} />
        </body>
      </Html>
    )
  }
}
