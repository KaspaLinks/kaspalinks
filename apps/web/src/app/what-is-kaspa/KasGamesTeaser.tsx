import { KASGAMES_URL } from "@/lib/kasgames";

/**
 * Teaser for KasGames, right under the BlockDAG visualizer. The page is
 * newcomer-facing, so it says up front that playing needs an own wallet and
 * 10 KAS.
 */
export function KasGamesTeaser() {
  return (
    <section className="card kasgames-teaser" id="kasgames">
      <span className="label">Try it</span>
      <h2>Feel 10 blocks per second</h2>
      <p>
        KasGames turns Kaspa’s speed into a game. In the Shooting Gallery every click is a shot, in
        Tug of War every press is a pull, in Reflex every tap races your reaction against the next
        block, in Block Hunt you shoot Kaspa’s own blocks as they fly by, and each one is a real
        transaction that is in a block in under a second. After the round you see every single one,
        linked to the explorer.
      </p>
      <div className="row kasgames-teaser-actions">
        <a className="btn btn-primary" href={KASGAMES_URL} rel="noopener" target="_blank">
          Play KasGames →
        </a>
        <a className="btn" href="#wallets">
          Get a wallet first
        </a>
      </div>
      <p className="muted kasgames-teaser-note">
        You need your own Kaspa wallet and exactly 10 KAS to start. A full round costs about 0.5 KAS
        in network fees; everything left goes back to your wallet when you finish.
      </p>
    </section>
  );
}
