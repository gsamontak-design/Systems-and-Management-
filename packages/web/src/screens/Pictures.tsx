import { Card, Header } from '../ui.js';
import { MarketingTabs } from './Marketing.js';
import { PictureMaker } from './PictureMaker.js';

/** Pictures for posts and anywhere else, saved to this computer. */
export function PicturesPage({ can }: { can: (op: string) => boolean }) {
  return (
    <>
      <Header title="Pictures" />
      <MarketingTabs current="pictures" can={can} />
      <Card title="Make a picture for an email or a post">
        <p className="muted">
          SAM draws it from your words, colours, shapes and your own photo. The AI can choose the
          words and the shape. It can’t paint, so it never makes a photo of a person or a place that
          is not real.
        </p>
        <PictureMaker ideas={can('pictureIdea')} />
      </Card>
    </>
  );
}
