// Sigma v3 has no dashed edge. This is the stock "clamped" line program with a dash mask in the
// fragment shader (dash length measured in screen pixels, so it stays constant while zooming),
// plus the stock arrow head, so flagged edges still point prerequisite -> dependant.
import { createEdgeArrowHeadProgram, createEdgeArrowProgram, createEdgeClampedProgram, createEdgeCompoundProgram } from 'sigma/rendering';

const OPTS = { lengthToThicknessRatio: 4, widenessToThicknessRatio: 3.5 };
const DASH_PX = 9; // one dash + one gap

function makeDashedLine(): any {
  const Base: any = createEdgeClampedProgram(OPTS);
  return class DashedLine extends Base {
    getDefinition() {
      const d = super.getDefinition();
      const vs = (d.VERTEX_SHADER_SOURCE as string)
        .replace('uniform float u_lengthToThicknessRatio;', 'uniform float u_lengthToThicknessRatio;\nuniform float u_dashScale;\nvarying float v_along;')
        .replace('v_normal = unitNormal;',
          'v_normal = unitNormal;\n  v_along = a_positionCoef * length((u_matrix * vec3(a_positionEnd, 1.0)).xy - (u_matrix * vec3(a_positionStart, 1.0)).xy) * u_dashScale;');
      const fs = (d.FRAGMENT_SHADER_SOURCE as string)
        .replace('precision mediump float;', 'precision highp float;\nvarying float v_along;')
        .replace('void main(void) {', 'void main(void) {\n  #ifndef PICKING_MODE\n  if (mod(v_along, 1.0) > 0.55) discard;\n  #endif');
      return { ...d, VERTEX_SHADER_SOURCE: vs, FRAGMENT_SHADER_SOURCE: fs, UNIFORMS: [...d.UNIFORMS, 'u_dashScale'] };
    }
    setUniforms(params: any, ctx: any) {
      super.setUniforms(params, ctx);
      // clip space spans 2 units over `width` CSS pixels
      ctx.gl.uniform1f(ctx.uniformLocations.u_dashScale, params.width / 2 / DASH_PX);
    }
  };
}

export const SolidArrow = createEdgeArrowProgram(OPTS);
export const DashedArrow = createEdgeCompoundProgram([makeDashedLine(), createEdgeArrowHeadProgram(OPTS)]);
