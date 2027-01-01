import { BandwidthSnapshot, ProxyViewModel } from '../viewmodel/ProxyViewModel';

@Component
export struct BandwidthButton {
  vm?: ProxyViewModel;
  @Prop target: string;
  @Prop group: string = '';
  onTap: () => void = () => {};
  @State open: boolean = false;

  @Builder
  panel() {
    BandwidthPanel({ vm: this.vm, target: this.target, group: this.group })
  }

  build() {
    Button($r('app.string.bw_title'))
      .height(26).fontSize(11).type(ButtonType.Capsule)
      .padding({ left: 8, right: 8 }).margin({ left: 4 })
      .backgroundColor($r('app.color.button_container_background'))
      .fontColor($r('sys.color.font_primary'))
      .onClick(() => {
        this.onTap();
        this.open = true;
      })
      .bindSheet($$this.open, this.panel(), {
        preferType: SheetType.CENTER, width: 460, height: 540, showClose: true,
        title: { title: this.target }, dragBar: false
      })
  }
}

@Component
struct BandwidthPanel {
  vm?: ProxyViewModel;
  target: string = '';
  group: string = '';
  @State download: string = 'https://speed.cloudflare.com/__down';
  @State upload: string = 'https://speed.cloudflare.com/__up';
  @State downSize: string = '10';
  @State upSize: string = '2';
  @State running: boolean = false;
  @State status: Resource = $r('app.string.bw_ready');
  @State down: string = '—';
  @State up: string = '—';
  private cancelled: boolean = false;

  aboutToDisappear(): void {
    this.cancelled = true;
  }

  private update(sample: BandwidthSnapshot): void {
    this.down = sample.downloadBytes > 0 ?
      (sample.phase === 'download' ? sample.downloadCurrentMbps : sample.downloadAvgMbps).toFixed(2) : '—';
    this.up = sample.uploadBytes > 0 ?
      (sample.phase === 'upload' ? sample.uploadCurrentMbps : sample.uploadAvgMbps).toFixed(2) : '—';
    if (sample.state === 'running') {
      this.status = sample.phase === 'upload' ? $r('app.string.bw_uploading') :
        sample.phase === 'download' ? $r('app.string.bw_downloading') : $r('app.string.bw_connect');
    } else if (sample.state === 'done') {
      this.status = $r('app.string.bw_done');
    } else {
      this.status = sample.failure === 'timeout' ? $r('app.string.bw_timeout') :
        sample.failure === 'direct_not_allowed' ? $r('app.string.bw_direct') :
        sample.failure === 'invalid' ? $r('app.string.bw_invalid') :
        sample.failure === 'busy' ? $r('app.string.bw_busy') :
        sample.failure === 'cancelled' ? $r('app.string.bw_cancelled') : $r('app.string.bw_error');
    }
  }

  private async start(): Promise<void> {
    const down = Number(this.downSize);
    const up = Number(this.upSize);
    this.down = '—';
    this.up = '—';
    if (!Number.isInteger(down) || down < 1 || down > 100 || !Number.isInteger(up) ||
      up < 0 || up > 25 || !this.download.trim().startsWith('https://') ||
      (up > 0 && !this.upload.trim().startsWith('https://'))) {
      this.status = $r('app.string.bw_invalid');
      return;
    }
    this.running = true;
    this.cancelled = false;
    this.status = $r('app.string.bw_connect');
    try {
      if (!this.vm) throw new Error('missing');
      await this.vm.testBandwidth(this.target, this.group, this.download, this.upload, down, up,
        () => this.cancelled, (sample: BandwidthSnapshot) => { this.update(sample); });
    } catch (error) {
      this.status = this.cancelled || (error as Error).message === 'cancelled' ?
        $r('app.string.bw_cancelled') : $r('app.string.bw_error');
    } finally {
      this.running = false;
    }
  }

  @Builder
  endpoint(label: Resource, isDown: boolean) {
    Column({ space: 6 }) {
      Text(label).fontSize(13)
      Row({ space: 6 }) {
        TextInput({ text: isDown ? this.download : this.upload }).layoutWeight(1).fontSize(13)
          .onChange((value: string) => {
            if (isDown) this.download = value;
            else this.upload = value;
          })
        TextInput({ text: isDown ? this.downSize : this.upSize }).width(72).type(InputType.Number)
          .onChange((value: string) => {
            if (isDown) this.downSize = value;
            else this.upSize = value;
          })
        Text('MiB').fontSize(12)
      }
    }.alignItems(HorizontalAlign.Start).enabled(!this.running)
  }

  build() {
    Scroll() {
      Column({ space: 16 }) {
        Text(this.group ? $r('app.string.bw_node') : $r('app.string.bw_group'))
          .fontSize(13).fontColor($r('sys.color.font_secondary'))
        this.endpoint($r('app.string.bw_download'), true)
        this.endpoint($r('app.string.bw_upload'), false)
        Row() {
          Text('↓ ' + this.down + ' Mbps').layoutWeight(1).fontSize(17).fontWeight(FontWeight.Medium)
          Text('↑ ' + this.up + ' Mbps').layoutWeight(1).fontSize(17).fontWeight(FontWeight.Medium)
        }.width('100%')
        Row({ space: 8 }) {
          if (this.running) {
            LoadingProgress().width(16).height(16)
          }
          Text(this.status).fontSize(14).layoutWeight(1)
        }.width('100%')
        Button(this.running ? $r('app.string.bw_cancel') : $r('app.string.bw_start'))
          .width('100%').onClick(() => {
            if (this.running) this.cancelled = true;
            else void this.start();
          })
      }.width('100%').padding(20).alignItems(HorizontalAlign.Start)
    }.width('100%')
  }
}
