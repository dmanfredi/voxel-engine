/**
 * Void floor render pipeline — draws the placeholder void planes (shader in
 * `shader/void-floor.ts`).
 *
 * Drawn AFTER the skybox with a depth test but no depth write: terrain (which
 * wrote depth in the main pass) occludes the planes, while the sky shows
 * through where the player looks down past terrain edges. That is what makes
 * the void sit "over the sky, beneath the blocks."
 *
 * Each plane is a large quad centered on the player's X/Z; world wrap is
 * ignored because a huge flat fill reads identically across the seam.
 */

import { msaaVariants } from './render-config';
import VoidFloorShader from './shader/void-floor';

// Per-plane uniform: vec4f params (centerX, planeY, centerZ, halfExtent) + vec4f color.
const VOID_PLANE_UNIFORM_SIZE = 32;
// Pool size — bands rendered per frame. Grow if more boundaries get drawn.
const MAX_VOID_PLANES = 4;

interface VoidPlaneSlot {
	buffer: GPUBuffer;
	bindGroup: GPUBindGroup;
	f32: Float32Array<ArrayBuffer>;
}

export interface VoidFloorRenderer {
	pipelines: Record<number, GPURenderPipeline>;
	/** Shared with the main voxel pipeline — VP matrix lives in binding 0. */
	sharedBindGroup0: GPUBindGroup;
	slots: VoidPlaneSlot[];
}

export interface VoidPlane {
	/** World-Y of the plane. */
	y: number;
	/** Straight (non-premultiplied) RGBA in 0..1; alpha is the fill opacity. */
	color: readonly [number, number, number, number];
}

export function initVoidFloorRenderer(
	device: GPUDevice,
	targetFormat: GPUTextureFormat,
	mainGroup0BGL: GPUBindGroupLayout,
	sharedBindGroup0: GPUBindGroup,
): VoidFloorRenderer {
	const module = device.createShaderModule({
		label: 'void floor shader',
		code: VoidFloorShader,
	});

	const group1Layout = device.createBindGroupLayout({
		label: 'void floor group 1',
		entries: [
			{
				binding: 0,
				visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
				buffer: { type: 'uniform' },
			},
		],
	});

	// Reuse mainGroup0BGL: the shader only reads binding 0 (the VP uniform).
	const pipelineLayout = device.createPipelineLayout({
		bindGroupLayouts: [mainGroup0BGL, group1Layout],
	});

	const pipelines = msaaVariants((sampleCount) =>
		device.createRenderPipeline({
			label: 'void floor pipeline',
			layout: pipelineLayout,
			vertex: { module, entryPoint: 'vs' },
			fragment: {
				module,
				entryPoint: 'fs',
				targets: [
					{
						format: targetFormat,
						blend: {
							color: {
								srcFactor: 'one',
								dstFactor: 'one-minus-src-alpha',
							},
							alpha: {
								srcFactor: 'one',
								dstFactor: 'one-minus-src-alpha',
							},
						},
					},
				],
			},
			// Horizontal quads viewed from above or below — no culling.
			primitive: { topology: 'triangle-list', cullMode: 'none' },
			// Depth test so terrain occludes; no write so planes don't block
			// each other or anything drawn afterward.
			depthStencil: {
				depthWriteEnabled: false,
				depthCompare: 'less',
				format: 'depth24plus',
			},
			multisample: { count: sampleCount },
		}),
	);
	const slots: VoidPlaneSlot[] = [];
	for (let i = 0; i < MAX_VOID_PLANES; i++) {
		const buffer = device.createBuffer({
			label: `void plane ${String(i)} uniform`,
			size: VOID_PLANE_UNIFORM_SIZE,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
		});
		const bindGroup = device.createBindGroup({
			label: `void plane ${String(i)} bind group`,
			layout: group1Layout,
			entries: [{ binding: 0, resource: { buffer } }],
		});
		slots.push({
			buffer,
			bindGroup,
			f32: new Float32Array(VOID_PLANE_UNIFORM_SIZE / 4),
		});
	}

	return { pipelines, sharedBindGroup0, slots };
}

/**
 * Draw the void planes, each centered on (centerX, centerZ) and spanning
 * `halfExtent` world units. Planes should be passed in ascending-Y order so
 * the higher (nearer-from-above) plane composites last.
 */
export function drawVoidFloor(
	pass: GPURenderPassEncoder,
	device: GPUDevice,
	renderer: VoidFloorRenderer,
	centerX: number,
	centerZ: number,
	halfExtent: number,
	planes: readonly VoidPlane[],
	sampleCount: number,
): void {
	const count = Math.min(planes.length, renderer.slots.length);
	if (count === 0) return;

	pass.setPipeline(renderer.pipelines[sampleCount]);
	pass.setBindGroup(0, renderer.sharedBindGroup0);
	for (let i = 0; i < count; i++) {
		const plane = planes[i];
		const slot = renderer.slots[i];
		if (!plane || !slot) continue;
		slot.f32[0] = centerX;
		slot.f32[1] = plane.y;
		slot.f32[2] = centerZ;
		slot.f32[3] = halfExtent;
		slot.f32[4] = plane.color[0];
		slot.f32[5] = plane.color[1];
		slot.f32[6] = plane.color[2];
		slot.f32[7] = plane.color[3];
		device.queue.writeBuffer(slot.buffer, 0, slot.f32);
		pass.setBindGroup(1, slot.bindGroup);
		pass.draw(6);
	}
}
