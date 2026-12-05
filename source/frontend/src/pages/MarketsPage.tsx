/**
 * Markets and news (Figma, side menu → Markets and news): the markets table, or one token's page
 * (#/markets/USDC), on the left; news on the right ("News", or "<token> news" on a token's page).
 * Ethereum and PAWS's five tokens only: Coinbase market data, RSS news over Tor (useNews.ts).
 *
 * Buy / Swap open those flows on the home screen; Ask Mittens opens the home chat with a question
 * about the headline typed in (not sent).
 */
import { Navigate, useNavigate, useParams } from "react-router";
import { HOME_PATH, MARKETS_PATH, useBackHome, type HomeNavState } from "@/app/navigation";
import { MainLayout } from "@/components/MainLayout";
import { MarketsPanel, NewsPanel, TokenDetailPanel, useMarketTokens, useNews, type NewsItem } from "@/features/markets";
import { TokenPosition } from "@/features/portfolio";
import { openExternal } from "@/lib/opener";
import styles from "./MarketsPage.module.css";

export default function MarketsPage() {
  const navigate = useNavigate();
  const backHome = useBackHome();
  const { symbol } = useParams();
  const data = useMarketTokens();
  const allNews = useNews();
  const token = symbol && data.status === "ready" ? data.tokens.find((t) => t.symbol.toLowerCase() === symbol.toLowerCase()) : undefined;
  if (symbol && data.status === "ready" && !token) return <Navigate to={MARKETS_PATH} replace />;

  const news = token && allNews.status === "ready" ? { ...allNews, items: allNews.items.filter((n) => n.symbols.includes(token.symbol)) } : allNews;
  const openHome = (state: HomeNavState) => navigate(HOME_PATH, { state });
  const ask = (n: NewsItem) => openHome({ ask: `What does this news mean for me: "${n.title}" (${n.source})?` });
  const read = (n: NewsItem) => n.url && void openExternal(n.url);

  return (
    <MainLayout mainClassName={styles.main}>
      {token ? (
        <TokenDetailPanel
          token={token}
          onBack={() => navigate(MARKETS_PATH)}
          onBuy={() => openHome({ action: "buy" })}
          onSwap={() => openHome({ action: "swap" })}
          position={<TokenPosition symbol={token.symbol} />}
        />
      ) : (
        <MarketsPanel data={data} onBack={backHome} onOpen={(s) => navigate(`${MARKETS_PATH}/${s}`)} />
      )}
      {/* key: a token's page starts its news list from the top */}
      <NewsPanel key={token?.symbol ?? "all"} title={token ? `${token.symbol} news` : "News"} news={news} onRead={read} onAsk={ask} />
    </MainLayout>
  );
}
