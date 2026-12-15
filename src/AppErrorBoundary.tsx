import { Component, type ErrorInfo, type ReactNode } from "react";

type Props = { children: ReactNode };
type State = { failed: boolean };

export default class AppErrorBoundary extends Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("MYTECK SPORT render failure", error, info.componentStack);
  }

  render() {
    if (this.state.failed) {
      return (
        <main role="alert" style={{minHeight:"100vh",display:"grid",placeItems:"center",padding:24,background:"#f4f7f5",color:"#172033",fontFamily:"system-ui,sans-serif"}}>
          <section style={{maxWidth:480,width:"100%",padding:28,borderRadius:24,background:"#fff",boxShadow:"0 12px 40px #15251b18"}}>
            <strong style={{color:"#167052",letterSpacing:2}}>MYTECK SPORT</strong>
            <h1 style={{fontSize:26,margin:"16px 0 8px"}}>Un affichage a rencontré un problème.</h1>
            <p style={{lineHeight:1.6,color:"#647084"}}>Tes données ne sont pas supprimées. Recharge l’application pour reprendre. Si le problème revient, ferme cet écran et rouvre MyTeck Sport.</p>
            <button type="button" onClick={()=>window.location.reload()} style={{border:0,borderRadius:12,padding:"14px 20px",background:"#167052",color:"#fff",fontWeight:700}}>Recharger MyTeck Sport</button>
          </section>
        </main>
      );
    }
    return this.props.children;
  }
}
